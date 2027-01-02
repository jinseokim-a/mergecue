import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceStore } from '../src/ops/commands.mjs';
import { recordDeployment, observe } from '../src/ops/model.mjs';
import { repairIncident } from '../src/ops/repair.mjs';
import { createLab, exampleEdit } from '../src/ops/replay.mjs';

const scope = { service: 'example', environment: 'preview' };
const sample = (at, version, ok = false) => ({ at, ok, version, status: ok ? 200 : 503, latencyMs: 20, error: ok ? null : 'http' });

async function fixture(t, version = 'bad') {
  const { cwd, dispose, file, broken, fixed } = createLab();
  t.after(dispose);
  const directory = mkdtempSync(join(tmpdir(), 'mc-repair-test-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const store = serviceStore({ directory, scope });
  const deployment = { ...scope, id: 'release-2', sha: broken, version: 'bad', at: 100, source: 'manual' };
  const state = await store.update(s =>
    observe(recordDeployment(s, deployment), sample(120, version), { failures: 1 }).state);
  const incidentId = state.incidents[0].id;
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  return { git, store, options: { store, cwd, file, incidentId }, deployment, broken, fixed };
}

test('the default saves a private verified patch without changing HEAD, refs, or incident status', async t => {
  const { git, store, options } = await fixture(t);
  const initial = git('show-ref');
  const { repair, patch } = await repairIncident(options, { propose: () => exampleEdit });
  assert.equal(repair.status, 'verified');
  assert.equal(statSync(patch).mode & 0o777, 0o600);
  assert.match(readFileSync(patch, 'utf8'), /\+import \{ formatCents as format \}/);
  assert.equal(git('show-ref'), initial);
  assert.equal(store.read().status, 'incident');
  assert.doesNotMatch(JSON.stringify(store.read()), /formatCents|diff --git/);
  await assert.rejects(repairIncident(options, { propose: () => assert.fail('duplicate') }), /already exists/);
});

test('a requested branch starts at the deployed SHA and leaves staged and dirty files alone', async t => {
  const { git, options, broken, fixed } = await fixture(t);
  const dirty = join(options.cwd, 'note.txt');
  writeFileSync(dirty, 'staged'); git('add', 'note.txt'); writeFileSync(dirty, 'unsaved');
  const snapshot = () => [git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('write-tree'), readFileSync(dirty, 'utf8')];
  const before = snapshot();
  const result = await repairIncident({ ...options, branch: true }, { propose: () => exampleEdit });
  assert.equal(result.repair.status, 'applied');
  assert.equal(result.branch, 'mergecue/' + result.repair.id);
  assert.equal(git('rev-parse', result.branch), result.commit);
  assert.equal(git('rev-parse', result.branch + '^'), broken);
  assert.equal(git('rev-parse', result.branch + '^{tree}'), git('rev-parse', fixed + '^{tree}'));
  assert.deepEqual(snapshot(), before);
});

test('refuses a weak or mismatched attribution before sending the file', async t => {
  for (const version of [null, 'no-release']) {
    const { options, store } = await fixture(t, version);
    await assert.rejects(repairIncident(options, { propose: () => assert.fail('unexpected provider') }), /exact/);
    assert.equal(store.read().repairs.length, 0);
  }
});

test('a concurrent claim loses before inference and the original claim fails if recovery supersedes it', async t => {
  const { store, options } = await fixture(t);
  const start = Promise.withResolvers();
  const wait = Promise.withResolvers();
  const task = repairIncident({ ...options, branch: true }, { propose() { start.resolve(); return wait.promise; } });
  await start.promise;
  assert.equal(store.read().repairs[0].status, 'pending');
  await assert.rejects(repairIncident(options, { propose: () => assert.fail('duplicate') }), /in progress/);
  await store.update(s => observe(s, sample(150, 'fixed', true), { recoveries: 1 }).state);
  wait.resolve(exampleEdit);
  await assert.rejects(task, /open incident/);
  assert.equal(store.read().repairs[0].status, 'failed');
  assert.equal(store.read().status, 'healthy');
  assert.deepEqual(readdirSync(store.artifacts), []);
});

test('late conflicting evidence cancels a pending repair and records no patch', async t => {
  const { store, options, git } = await fixture(t);
  const before = git('show-ref');
  await assert.rejects(repairIncident({ ...options, branch: true }, { async propose() {
    await store.update(s => observe(s, sample(200, 'contradiction')).state);
    return exampleEdit;
  } }), /exact/);
  assert.equal(git('show-ref'), before);
  assert.equal(store.read().repairs[0].status, 'failed');
  assert.deepEqual(readdirSync(store.artifacts), []);
});

test('a failed proposal is recorded without source or provider diagnostics and can be retried', async t => {
  const { options, store } = await fixture(t);
  await assert.rejects(repairIncident(options, { propose() { throw new Error('private-response'); } }), /private-response/);
  assert.equal(store.read().repairs[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(store.read()), /private-response/);
  const result = await repairIncident(options, { propose: () => exampleEdit });
  assert.equal(result.repair.status, 'verified');
  assert.equal(store.read().repairs.length, 2);
});

test('expired and superseded claims become terminal on the next observation, even without another repair', async t => {
  const { store, options, deployment } = await fixture(t);
  const { recordRepair } = await import('../src/ops/model.mjs');
  const request = { id: 'fix-stale', at: 150, incidentId: options.incidentId, deploymentId: deployment.id,
    status: 'pending', model: 'example', file: options.file, reason: 'Checking.' };
  await store.update(s => recordRepair(s, request));
  assert.equal(store.read().repairs[0].status, 'failed');
  assert.match(store.read().repairs[0].reason, /timed out/);
  await store.update(s => recordRepair(s, { ...request, id: 'fix-recent', at: Date.now() }));
  await store.update(s => observe(s, sample(400, 'good', true), { recoveries: 1 }).state);
  assert.equal(store.read().repairs.find(r => r.id === 'fix-recent').status, 'failed');
});

test('restarting after verify rechecks the saved patch and records an already-created branch exactly once', async t => {
  const { store, options, git, broken } = await fixture(t);
  const saved = await repairIncident(options, { propose: () => exampleEdit });
  const { createRepairBranch } = await import('../src/ops/patch.mjs');
  // Simulate termination after update-ref but before the status file rename.
  const existing = createRepairBranch({
    cwd: options.cwd, sha: broken, id: saved.repair.id, file: options.file,
    before: git('show', broken + ':' + options.file) + '\n',
    after: git('show', 'HEAD:' + options.file) + '\n',
  });
  await store.update(s => observe(s, sample(2000, 'good', true), { recoveries: 1 }).state);
  const noAI = { propose: () => assert.fail('must not repeat inference') };
  for (let i = 0; i < 2; i++) {
    const result = await repairIncident({ ...options, branch: true }, noAI);
    assert.equal(result.commit, existing.commit);
    assert.equal(result.branch, existing.branch);
    assert.equal(result.repair.status, 'applied');
  }
  assert.equal(store.read().repairs.length, 1);
  assert.equal(store.read().status, 'healthy');
});

test('saved evidence can be promoted to a local branch without resending or trusting a modified patch', async t => {
  const { store, options, git, fixed } = await fixture(t);
  const saved = await repairIncident(options, { propose: () => exampleEdit });
  const original = readFileSync(saved.patch);
  const before = git('show-ref');
  const noAI = { propose: () => assert.fail('unexpected inference') };
  writeFileSync(saved.patch, 'changed');
  await assert.rejects(repairIncident({ ...options, branch: true }, noAI), /patch has changed/);
  assert.equal(git('show-ref'), before);
  writeFileSync(saved.patch, original);
  const applied = await repairIncident({ ...options, branch: true }, noAI);
  assert.equal(applied.repair.id, saved.repair.id);
  assert.equal(git('rev-parse', applied.branch + '^{tree}'), git('rev-parse', fixed + '^{tree}'));
  assert.equal(store.read().repairs.length, 1);
});

async function withTestFile(t) {
  const input = await fixture(t);
  const { git, options, broken, deployment, store } = input;
  git('switch', '--detach', broken);
  const name = 'check.test.mjs';
  writeFileSync(join(options.cwd, name), "import {total} from './src/invoice.mjs';\n");
  git('add', name);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'include a regression');
  const sha = git('rev-parse', 'HEAD');
  await store.update(state => recordDeployment(state, { ...deployment, id: 'newer', at: 110, sha }));
  return { ...input, options: { ...options, test: name } };
}

test('recovery during a slow baseline prevents sending any source to the provider', async t => {
  const { store, options } = await withTestFile(t);
  let calls = 0;
  await assert.rejects(repairIncident(options, {
    async run() {
      await store.update(s => observe(s, sample(200, 'healthy', true), { recoveries: 1 }).state);
      return { passed: false, tests: 1, failures: 1 };
    },
    propose() { calls++; return exampleEdit; },
  }), /open incident/);
  assert.equal(calls, 0);
  assert.equal(store.read().repairs[0].status, 'failed');
  assert.deepEqual(readdirSync(store.artifacts), []);
});

test('no configured adapter leaves no failed claim and still allows a verified patch to be applied', async t => {
  const { store, options } = await fixture(t);
  await assert.rejects(repairIncident({ ...options, branch: true }), /requires --ai-command/);
  assert.equal(store.read().repairs.length, 0);
  const saved = await repairIncident(options, { propose: () => exampleEdit });
  const applied = await repairIncident({ ...options, branch: true });
  assert.equal(applied.repair.id, saved.repair.id);
  assert.equal(applied.repair.status, 'applied');
});
