import assert from 'node:assert/strict';
import test from 'node:test';
import { initialState, observe, recordDeployment, recordRepair, validateState } from '../src/ops/model.mjs';

const scope = { service: '결제 API', environment: 'prod' };
const empty = () => initialState(scope);
const release = (id = 'd', at = 1, version = 'v1') => ({ ...scope, id, at, version, sha: 'a'.repeat(40), source: 'manual' });
const fail = (at, version = null) => ({ at, version, ok: false, status: 503, latencyMs: 5, error: 'http' });
const pass = at => ({ at, version: 'healthy', ok: true, status: 204, latencyMs: 2, error: null });
const step = (state, sample) => observe(state, sample, { failures: 1, recoveries: 1 }).state;
const reload = state => validateState(JSON.parse(JSON.stringify(state)));
const opened = () => step(recordDeployment(empty(), release()), fail(10, 'v1'));
const repair = state => ({ id: 'r', incidentId: state.incidents[0].id, deploymentId: 'd', at: 12,
  status: 'pending', model: 'external-command', file: 'src/app.ts', reason: 'Awaiting verification.' });

function match(state) {
  const { kind, deploymentId, ageMs } = state.incidents.at(-1).attribution;
  return [kind, deploymentId, ageMs];
}
const unknown = ['unknown', null, null];

test('a scope starts empty and accepts up to 100 printable Unicode code points', () => {
  const input = { ...scope, service: '🦉'.repeat(100) };
  assert.deepEqual(initialState(input), { schemaVersion: 1, ...input, status: 'unknown', failureStreak: 0,
    successStreak: 0, deployments: [], incidents: [], samples: [], repairs: [] });
  for (const service of ['', null, ' x', 'x ', 'a\nline', 'x\u0080', 'a\u202eb', '\ud800', input.service + 'x']) {
    assert.throws(() => initialState({ ...scope, service }), /service/);
  }
  assert.throws(() => initialState({ ...scope, environment: ' ' }), /environment/);
});

test('a break resets degradation; flapping reuses one alarm until consecutive successes resolve it', () => {
  let state = empty();
  const events = [];
  for (const sample of [fail(0, 'irrelevant'), pass(1), fail(2), fail(3, 'v1'), fail(4), fail(5), pass(6),
    fail(7, 'v1'), pass(8), pass(9), pass(10)]) {
    const before = structuredClone(state);
    const result = observe(state, sample);
    assert.deepEqual(state, before);
    state = reload(result.state);
    events.push([state.status, result.transition, result.incidentId]);
  }
  const [incident] = state.incidents;
  assert.equal(state.incidents.length, 1);
  assert.match(incident.id, /^[a-zA-Z0-9_.-]{1,128}$/);
  assert.deepEqual(events, [
    ['degraded', null, null], ['healthy', null, null], ['degraded', null, null], ['degraded', null, null],
    ['incident', 'opened', incident.id], ['incident', null, null], ['recovering', null, null], ['incident', null, null],
    ['recovering', null, null], ['healthy', 'resolved', incident.id], ['healthy', null, null],
  ]);
  assert.deepEqual(incident, { id: incident.id, startedAt: 2, openedAt: 4, resolvedAt: 9, version: 'v1',
    failures: 5, attribution: { kind: 'unknown', deploymentId: null, ageMs: null, reason: incident.attribution.reason } });
  assert.deepEqual([state.successStreak, state.failureStreak], [3, 0]);
});

test('only consistent HTTP or transport outcomes at strictly increasing times advance a streak', () => {
  const first = observe(empty(), { ...fail(2), status: null, error: 'timeout' }).state;
  const second = observe(first, { ...fail(3), status: null, error: 'network' }).state;
  assert.equal(observe(second, { ...fail(4), status: 599 }).transition, 'opened');
  assert.equal(observe(first, { ...pass(3), status: 299 }).state.status, 'healthy');
  for (const patch of [{ at: 2 }, { at: 1 }, { at: 2.1 }, { at: 2 ** 53 }, { at: '3' }, { status: 99 }, { status: 600 },
    { ok: 0 }, { ok: true, error: null }, { status: 200 }, { error: 'network' }, { error: null }, { status: null },
    { status: 500.5 }, { latencyMs: -1 }, { latencyMs: Infinity }, { version: '' }, { body: 'private' }]) {
    assert.throws(() => observe(first, { ...fail(3), ...patch }), /sample/);
  }
  for (const options of [{ failures: 0 }, { failures: 1.1 }, { recoveries: -1 }, { recoveries: '2' }]) {
    assert.throws(() => observe(first, pass(3), options), /threshold/);
  }
});

test('deployments are scoped, exact, idempotent and ordered by time then ASCII id', () => {
  const d = { ...release('B', 5, '🐧'.repeat(128)), source: 'github', sha: 'b'.repeat(64) };
  const original = recordDeployment(empty(), d);
  const state = recordDeployment(recordDeployment(original, release('A', 5)), release('z', 0));
  assert.deepEqual(original.deployments, [d]);
  assert.deepEqual(state.deployments.map(item => item.id), ['z', 'A', 'B']);
  assert.deepEqual(recordDeployment(reload(state), { ...d }), state);
  for (const patch of [{ service: 'web' }, { environment: 'dev' }, { source: 'CI' }, { at: -1 }, { at: 5.1 },
    { version: d.version + 'x' }, { version: 'x\r' }, { sha: 'F'.repeat(40) }, { sha: 'a'.repeat(41) },
    { id: 'x/y' }, { id: 'a'.repeat(129) }, { token: 'private' }]) {
    assert.throws(() => recordDeployment(empty(), { ...d, ...patch }), /deployment/);
  }
  assert.throws(() => recordDeployment(state, { ...d, at: 6 }), /duplicate/);
});

test('timestamps include the last ISO-renderable millisecond but not the next safe integer', () => {
  const last = 8_640_000_000_000_000;
  const state = step(recordDeployment(empty(), release('d', last)), fail(last, 'v1'));
  assert.deepEqual(match(reload(recordRepair(state, { ...repair(state), at: last }))), ['version', 'd', 0]);
  assert.throws(() => recordDeployment(empty(), release('d', last + 1)), /deployment/);
  assert.throws(() => observe(state, pass(last + 1)), /sample/);
  assert.throws(() => recordRepair(state, { ...repair(state), at: last + 1 }), /repair/);
});

test('late releases reconcile closed incidents at the first failure, not the alarm or recovery time', () => {
  let state = recordDeployment(empty(), release('between', 11));
  state = observe(state, fail(10)).state;
  state = observe(state, fail(12, 'v1'), { failures: 2 }).state;
  assert.deepEqual(match(state), unknown);
  const closed = step(state, pass(14));
  const late = [release('other', 9, 'v2'), release('same', 10), release('older', 3)];
  const result = late.reduce(recordDeployment, closed);
  assert.deepEqual(result, late.toReversed().reduce(recordDeployment, closed));
  assert.deepEqual(match(reload(result)), ['version', 'same', 0]);
  assert.equal(result.incidents[0].resolvedAt, 14);
  assert.deepEqual(match(closed), unknown);
});

test('full SHA evidence outlives the time window, while mismatches and abbreviated SHAs never fall back', () => {
  for (const size of [40, 64]) {
    const d = { ...release(), sha: 'b'.repeat(size) };
    const state = recordDeployment(recordDeployment(empty(), d), release('new', 90_000_000, 'v2'));
    assert.deepEqual(match(step(state, fail(90_000_001, d.sha))), ['version', 'd', 90_000_000]);
    for (const version of ['v3', 'V2', d.sha.slice(0, 8)]) assert.deepEqual(match(step(state, fail(90_000_001, version))), unknown);
  }
});

test('without a version, only a unique preceding release up to 24 hours old is weak evidence', () => {
  const state = recordDeployment(recordDeployment(empty(), release('old', 0)), release());
  const recent = step(state, fail(86_400_001));
  assert.deepEqual(match(recent), ['recent', 'd', 86_400_000]);
  assert.deepEqual(match(step(state, fail(86_400_002))), unknown);
  assert.deepEqual(match(recordDeployment(recent, release('tie', 1, 'v2'))), unknown);
  assert.deepEqual(match(step(recent, fail(86_400_002, 'v1'))), ['version', 'd', 86_400_000]);
});

test('equally recent matches abstain until a newer eligible deployment disambiguates them', () => {
  const tied = recordDeployment(opened(), release('tie'));
  assert.deepEqual(match(tied), unknown);
  assert.deepEqual(match(recordDeployment(tied, release('other', 9, 'v2'))), unknown);
  assert.deepEqual(match(recordDeployment(tied, release('next', 9))), ['version', 'next', 1]);
});

test('disagreeing failures before or after opening remain inconclusive across pruning and imports', () => {
  for (const failures of [1, 2]) {
    let state = observe(recordDeployment(empty(), release()), fail(2, 'v1'), { failures }).state;
    state = observe(state, fail(3, 'v2'), { failures }).state;
    assert.deepEqual(match(state), unknown);
    for (let at = 4; at < 70; at++) state = step(state, fail(at, 'v1'));
    const imported = recordDeployment(reload(state), release('new', 2));
    assert.deepEqual(match(imported), unknown);
    assert.equal(imported.incidents[0].version, null);
  }
});

test('thresholds beyond the sample window retain first failure time and version across a reload', () => {
  let state = recordDeployment(empty(), release());
  for (let at = 2; at <= 62; at++) state = observe(state, fail(at, at === 2 ? 'v1' : null), { failures: 62 }).state;
  assert.deepEqual(state.samples.map(s => s.at), Array.from({ length: 60 }, (_, i) => i + 3));
  const result = observe(reload(state), fail(63), { failures: 62 });
  assert.equal(result.transition, 'opened');
  assert.deepEqual(match(reload(result.state)), ['version', 'd', 1]);
  assert.equal(result.state.incidents[0].failures, 62);
  assert.deepEqual(Object.keys(step(state, pass(63))), Object.keys(empty()));
});

test('pruning retains both tie witnesses and the release used by historical repairs', () => {
  let state = opened();
  state = recordRepair(state, repair(state));
  const future = Array.from({ length: 499 }, (_, i) => release(`f-${i}`, 20 + i));
  state = recordDeployment({ ...state, deployments: [...state.deployments, ...future] }, release('new', 5));
  assert.deepEqual(match(reload(state)), ['version', 'new', 5]);
  const tied = recordDeployment(recordDeployment(state, release('tie', 5)), release('latest', 900));
  assert.deepEqual(match(reload(tied)), unknown);
  assert.equal(tied.deployments.length, 500);
  assert.deepEqual(tied.deployments.slice(0, 4).map(d => d.id), ['d', 'new', 'tie', 'f-3']);
  assert.equal(tied.repairs[0].deploymentId, 'd');
});

test('the deployment cutoff never turns an old tie into a unique match for a new incident', () => {
  const deployments = [release('a'), release('b'), ...Array.from({ length: 498 }, (_, i) => release(`d-${i}`, 2 + i, 'v2'))];
  const state = recordDeployment({ ...empty(), deployments }, release('latest', 500, 'v2'));
  assert.deepEqual(match(step(state, fail(501, 'v1'))), unknown);
  assert.deepEqual(match(step(state, fail(501, 'v2'))), ['version', 'latest', 1]);
});

function pinnedHistory(otherAt) {
  const a = release();
  const b = { ...release('peer', otherAt), sha: 'b'.repeat(40) };
  const newer = Array.from({ length: 498 }, (_, i) => ({ ...release(`f-${i}`, 20 + i, `other-${i}`), sha: 'c'.repeat(40) }));
  const state = step({ ...empty(), deployments: [a, b, ...newer] }, fail(10, a.sha));
  return step(recordRepair(state, { ...repair(state), status: 'verified' }), pass(13));
}
const latest = { ...release('latest', 520, 'v2'), sha: 'e'.repeat(40) };

for (const [scenario, at] of [['a tie', 1], ['a newer match', 2]]) {
  test(`pruning ${scenario} cannot authorize a new repair against a pinned historical release`, () => {
    const before = pinnedHistory(at);
    const pruned = reload(recordDeployment(before, latest));
    assert.equal(pruned.deployments.length, 500);
    assert.deepEqual(pruned.incidents, before.incidents);
    assert.deepEqual(pruned.repairs, before.repairs);
    const failed = reload(step(pruned, fail(600, 'v1')));
    assert.deepEqual(match(failed), unknown);
    const claim = { ...repair(failed), id: 'new', incidentId: failed.incidents.at(-1).id, at: 601 };
    assert.throws(() => recordRepair(failed, claim), /version match/);
    const recovered = step(step(failed, fail(601, 'v1')), pass(602));
    assert.equal(recovered.status, 'healthy');
    assert.deepEqual(match(reload(recovered)), unknown);
    assert.deepEqual(match(step(recovered, fail(603, 'v2'))), ['version', 'latest', 83]);
  });
}

test('an unmatched version stays unknown on a late import inside pruned history, but accepts a newer witness', () => {
  const pruned = recordDeployment(pinnedHistory(2), latest);
  const backdated = recordDeployment(pruned, release('older', 0, 'other'));
  const failed = step(reload(backdated), fail(600, 'missing'));
  assert.deepEqual(match(failed), unknown);
  const stale = recordDeployment(reload(failed), release('stale', 2, 'missing'));
  assert.deepEqual(match(reload(stale)), unknown);
  const future = recordDeployment(stale, release('future', 601, 'missing'));
  assert.deepEqual(match(future), unknown);
  const newer = recordDeployment(future, release('late', 590, 'missing'));
  assert.deepEqual(match(reload(newer)), ['version', 'late', 10]);
  assert.deepEqual(match(recordDeployment(newer, release('tie', 590, 'missing'))), unknown);
});

test('pruning protects evidence already observed, not a version first learned after the cutoff', () => {
  const before = pinnedHistory(1);
  for (const failures of [1, 2]) {
    const start = version => observe(before, fail(600, version), { failures }).state;
    const finish = state => step(reload(recordDeployment(state, latest)), fail(601, release().sha));
    assert.deepEqual(match(reload(finish(start(release().sha)))), ['version', 'd', 599]);
    assert.deepEqual(match(reload(finish(start(null)))), unknown);
  }
});

test('persisted pruning bounds and attribution must agree with the failure history', () => {
  const pruned = recordDeployment(pinnedHistory(2), latest);
  const pending = observe(pruned, fail(600, 'v1')).state;
  const state = step(reload(pending), fail(601));
  const incident = state.incidents.at(-1);
  const exact = step(pinnedHistory(2), fail(600, release().sha)).incidents.at(-1).attribution;
  for (const patch of [{ attribution: exact }, { prunedThrough: 3 }, { prunedThrough: null }]) {
    assert.throws(() => validateState({ ...state, incidents: state.incidents.with(-1, { ...incident, ...patch }) }), TypeError);
  }
  assert.throws(() => validateState({ ...pending, failureRun: { ...pending.failureRun, prunedThrough: -1 } }), TypeError);
  assert.throws(() => validateState({ ...state, prunedThrough: 8_640_000_000_000_001 }), TypeError);
});

test('the last 100 incidents survive sample rollover without retaining orphaned repairs', () => {
  let state = opened();
  state = recordRepair(state, repair(state));
  for (let at = 13; at <= 213; at++) state = step(state, at % 2 ? pass(at) : fail(at));
  const { incidents, repairs } = reload(state);
  assert.deepEqual(incidents.map(i => i.startedAt), Array.from({ length: 100 }, (_, i) => 14 + i * 2));
  assert.equal(new Set(incidents.map(i => i.id)).size, 100);
  assert.deepEqual(repairs, []);
});

test('persistence rejects fabricated evidence, timelines, stray keys and bad streaks without echoing data', () => {
  const state = observe(opened(), pass(11)).state;
  const incident = state.incidents[0];
  const bad = [null, { ...state, schemaVersion: 2 }, { ...state, privatePayload: 'secret' }, { ...state, status: 'healthy' },
    { ...state, failureStreak: 1 }, { ...state, successStreak: 0 }, { ...state, samples: state.samples.toReversed() },
    { ...state, deployments: [release(), release()] }, { ...state, incidents: [incident, incident] },
    { ...state, deployments: [{ ...release(), service: 'different' }] }];
  for (const patch of [{ failures: 2 }, { startedAt: 11 }, { openedAt: 11 }, { resolvedAt: 9 }, { version: 'v2' },
    { attribution: { ...incident.attribution, reason: 'secret' } }, { attribution: { ...incident.attribution, ageMs: 0 } },
    { attribution: { ...incident.attribution, deploymentId: 'missing' } }, { extra: 'secret' }]) {
    bad.push({ ...state, incidents: [{ ...incident, ...patch }] });
  }
  for (const item of bad) assert.throws(() => validateState(item), e => e instanceof TypeError && !/secret|privatePayload/.test(e.message));
  assert.equal(validateState(state), state);
});

test('validation requires plain JSON data and does not execute accessors', () => {
  const closed = step(opened(), pass(11));
  closed.incidents[0].resolvedAt = undefined;
  assert.throws(() => validateState(closed), /incident/);
  const state = opened();
  Object.defineProperty(state.samples, 0, { get: () => assert.fail('getter executed') });
  assert.throws(() => validateState(state), /samples/);
});

test('repair upserts advance status without resolving an incident or mutating earlier reports', () => {
  const initial = opened();
  const r = repair(initial);
  const pending = recordRepair(initial, r);
  const verified = recordRepair(pending, { ...r, status: 'verified', at: 14, reason: 'Checks passed.' });
  const applied = { ...r, status: 'applied', at: 15, reason: 'Applied.' };
  for (const from of [pending, verified]) {
    const result = recordRepair(reload(from), applied);
    assert.deepEqual(result, { ...initial, repairs: [applied] });
    assert.deepEqual(recordRepair(result, applied), result);
    assert.throws(() => recordRepair(result, { ...r, at: 16 }), /transition/);
  }
  assert.deepEqual(pending.repairs, [r]);
  assert.equal(recordRepair(pending, { ...r, status: 'failed' }).repairs[0].status, 'failed');
  assert.throws(() => recordRepair(verified, { ...r, at: 15, status: 'failed' }), /transition/);
  assert.throws(() => recordRepair(verified, { ...applied, at: 13 }), /order/);
  assert.throws(() => recordRepair(verified, { ...applied, file: 'src/other.js' }), /identity/);
});

test('repairs require current exact evidence and bounded metadata for a safe source path', () => {
  const state = opened();
  const r = repair(state);
  for (const file of ['/root.js', '../file.ts', './x.js', 'x//y.js', 'src/../x.js', 'C:/file.js', 'x\\y.js',
    'src/.env.js', '.github/hook.js', 'node_modules/a.js', 'x.d.ts', 'file.json', 'src/x\n.js', 'NUL.ts',
    'src/__tests__/app.js', 'src/file.test.ts', 'fixtures/file.js', 'a'.repeat(240) + '.ts']) {
    assert.throws(() => recordRepair(state, { ...r, file }), /path/);
  }
  for (const patch of [{ at: 9 }, { incidentId: 'other' }, { deploymentId: 'other' }, { status: 'running' },
    { patch: 'private' }, { source: 'private' }, { token: 'private' }, { reason: 'token: private' },
    { model: 'sk-private' }, { reason: 'return { code: true };' }, { reason: 'line\nbreak' }]) {
    assert.throws(() => recordRepair(state, { ...r, ...patch }), /repair/);
    assert.throws(() => validateState({ ...state, repairs: [{ ...r, ...patch }] }), /repair/);
  }
  for (const changed of [step(recordDeployment(empty(), release()), fail(10)), recordDeployment(state, release('tie')),
    recordDeployment(state, release('newer', 2)), step(state, fail(11, 'other'))]) {
    assert.throws(() => recordRepair(changed, r), /repair/);
  }
});

test('a pending repair can fail but cannot advance after the evidence changes', () => {
  const state = opened();
  const r = repair(state);
  const pending = recordRepair(state, r);
  for (const changed of [step(pending, fail(13, 'other')), recordDeployment(pending, release('late', 3))]) {
    const failed = { ...r, status: 'failed', at: 14, reason: 'Deployment changed.' };
    assert.deepEqual(reload(recordRepair(changed, failed)).repairs, [failed]);
    for (const status of ['verified', 'applied']) {
      assert.throws(() => recordRepair(changed, { ...r, at: 14, status }), /version match/);
    }
  }
});

test('after evidence loss only the same verified repair can reconcile an already validated branch', () => {
  const state = opened();
  const verified = recordRepair(state, { ...repair(state), status: 'verified' });
  const applied = { ...repair(state), at: 14, status: 'applied', reason: 'Local branch only.' };
  for (const changed of [step(verified, fail(13, 'other')), recordDeployment(verified, release('tie')),
    recordDeployment(verified, release('late', 3))]) {
    const restarted = reload(changed);
    const updated = recordRepair(restarted, applied);
    assert.deepEqual(reload(updated), { ...restarted, repairs: [applied] });
    assert.throws(() => recordRepair(restarted, { ...applied, id: 'new' }), /version match/);
    for (const patch of [{ file: 'src/other.js' }, { model: 'other' }, { at: 11 }]) {
      assert.throws(() => recordRepair(restarted, { ...applied, ...patch }), /identity or order/);
    }
  }
});

test('a persisted incident cannot start halfway through a visible streak', () => {
  const state = observe(observe(empty(), fail(0)).state, fail(1), { failures: 2 }).state;
  const fabricated = step(empty(), fail(1)).incidents;
  assert.throws(() => validateState({ ...state, incidents: fabricated }), /incident/);
});

test('repair retention drops the chronologically oldest, not the last imported', () => {
  let state = opened();
  const r = repair(state);
  for (let at = 110; at >= 10; at--) state = recordRepair(state, { ...r, id: `r${at}`, at });
  assert.deepEqual(reload(state).repairs.map(item => item.at), Array.from({ length: 100 }, (_, i) => i + 11));
});
