// allow: SIZE_OK — the persisted state machine and its invariants share one schema.
import { isDeepStrictEqual } from 'node:util';
import { isSourcePath } from '../paths.mjs';

const day = 86_400_000;
const sampleLimit = 60;
const conflictReason = 'Failing probes reported different versions.';
const nonnegative = n => Number.isFinite(n) && n >= 0 && !Object.is(n, -0);
const integer = n => Number.isSafeInteger(n) && nonnegative(n);
const timestamp = n => integer(n) && n <= 8_640_000_000_000_000;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value);
const label = (value, max = 128) => typeof value === 'string' && value.length > 0 && value.length <= max * 2 &&
  value.trim() === value && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && [...value].length <= max;
const chronological = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const active = state => state.incidents.at(-1)?.resolvedAt === null;

function check(condition, field) {
  if (!condition) throw new TypeError(`Invalid ${field}.`);
}

function dataField(value, key) {
  const prop = Object.getOwnPropertyDescriptor(value, key);
  return prop?.enumerable && 'value' in prop;
}

function exact(value, names, field) {
  const keys = names.split(' ');
  check(value && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => dataField(value, key)), `${field} fields`);
}

function exactWithCutoff(value, names, field) {
  const pruned = value != null && Object.hasOwn(value, 'prunedThrough');
  exact(value, names + (pruned ? ' prunedThrough' : ''), field);
  if (pruned) check(timestamp(value.prunedThrough), `${field} pruning time`);
}

function scope({ service, environment }) {
  check(label(service, 100) && label(environment, 100), 'service or environment');
}

export function initialState(input) {
  exact(input, 'service environment', 'scope');
  scope(input);
  return { schemaVersion: 1, ...input, status: 'unknown', failureStreak: 0, successStreak: 0,
    deployments: [], incidents: [], samples: [], repairs: [] };
}

function validateDeployment(d, state) {
  exact(d, 'id service environment version sha at source', 'deployment');
  check(d.service === state.service && d.environment === state.environment, 'deployment scope');
  check(id(d.id) && timestamp(d.at) && label(d.version), 'deployment id, time or version');
  check(typeof d.sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(d.sha), 'deployment sha');
  check(['github', 'manual'].includes(d.source), 'deployment source');
}

function validateSample(s) {
  exact(s, 'at ok status latencyMs version error', 'sample');
  check(timestamp(s.at) && nonnegative(s.latencyMs), 'sample time or latency');
  check(s.version === null || label(s.version), 'sample version');
  if (s.status === null) {
    check(s.ok === false && ['timeout', 'network'].includes(s.error), 'sample transport error');
  } else {
    const ok = integer(s.status) && s.status >= 200 && s.status < 300;
    check(integer(s.status) && s.status >= 100 && s.status <= 599 && s.ok === ok &&
      s.error === (ok ? null : 'http'), 'sample HTTP status or error');
  }
}

// Null versions add no evidence. Once two versions disagree, later probes cannot undo it.
function addFailure(run, sample) {
  const version = run?.version ?? sample.version;
  const conflict = run?.conflict || (sample.version !== null && sample.version !== version);
  return { startedAt: run?.startedAt ?? sample.at, version: conflict ? null : version, conflict };
}

const evidence = incident => ({ startedAt: incident.startedAt, version: incident.version,
  conflict: incident.attribution.reason === conflictReason, prunedThrough: incident.prunedThrough });
const pending = state => state.failureRun ?? state.samples.slice(-state.failureStreak).reduce(addFailure, null);
const matches = (d, version) => d.version === version || d.sha === version;

// Two witnesses at the best timestamp suffice to prove ambiguity, even after pruning.
function candidates(deployments, run) {
  const found = [];
  if (run.conflict) return found;
  for (let i = deployments.length - 1; i >= 0; i--) {
    const d = deployments[i];
    if (d.at > run.startedAt) continue;
    if (found.length && d.at < found[0].at) break;
    if (run.version === null ? run.startedAt - d.at <= day : matches(d, run.version)) found.push(d);
    if (found.length === 2) break;
  }
  return found;
}

function attribution(deployments, run) {
  const unknown = reason => ({ kind: 'unknown', deploymentId: null, ageMs: null, reason });
  if (run.conflict) return unknown(conflictReason);
  const [best, tie] = candidates(deployments, run);
  if (run.prunedThrough !== undefined && (!best || best.at <= run.prunedThrough)) {
    return unknown('Deployment history was pruned; a unique match cannot be verified.');
  }
  if (tie) return unknown('Multiple eligible deployments share the latest timestamp.');
  if (!best) return unknown(run.version === null ? 'No preceding deployment within 24 hours.' :
    'No deployment matched the observed version at or before the first failure.');
  const exactMatch = run.version !== null;
  return { kind: exactMatch ? 'version' : 'recent', deploymentId: best.id, ageMs: run.startedAt - best.at,
    reason: exactMatch ? 'Failing probe version matches the release or commit.' : 'Timing only: deployment within 24 hours.' };
}

function retained(deployments, state) {
  if (deployments.length <= 500) return { deployments };
  const keep = new Set(state.repairs.map(r => r.deploymentId));
  const runs = state.incidents.map(evidence);
  const failureRun = state.status === 'degraded' ? pending(state) : null;
  if (failureRun) runs.push(failureRun);
  for (const run of runs) {
    for (const d of candidates(deployments, run)) keep.add(d.id);
  }
  // A pinned survivor may have lost a tie or a newer match. Remember the latest
  // eviction, even when an out-of-order import is itself immediately evicted.
  const removable = deployments.filter(d => !keep.has(d.id));
  const first = removable[0];
  const remaining = first.at === removable.at(-1).at ? deployments.filter(d => d !== first) :
    deployments.filter(d => d.at !== first.at || keep.has(d.id));
  return { deployments: remaining, prunedThrough: Math.max(state.prunedThrough ?? 0, first.at),
    ...(failureRun ? { failureRun } : {}) };
}

export function recordDeployment(state, deployment) {
  validateState(state);
  validateDeployment(deployment, state);
  const previous = state.deployments.find(d => d.id === deployment.id);
  if (previous) {
    check(isDeepStrictEqual(previous, deployment), 'duplicate deployment id with different data');
    return state;
  }
  const history = retained([...state.deployments, { ...deployment }].sort(chronological), state);
  const incidents = state.incidents.map(i => ({ ...i, attribution: attribution(history.deployments, evidence(i)) }));
  return { ...state, ...history, incidents };
}

function statusOf(state) {
  if (!state.samples.length) return 'unknown';
  if (active(state)) return state.successStreak ? 'recovering' : 'incident';
  return state.successStreak ? 'healthy' : 'degraded';
}

export function observe(state, sample, { failures = 3, recoveries = 2 } = {}) {
  validateState(state);
  validateSample(sample);
  check(integer(failures) && failures > 0 && integer(recoveries) && recoveries > 0, 'observation thresholds');
  check(!state.samples.length || sample.at > state.samples.at(-1).at, 'sample order: times must strictly increase');
  const { failureRun, ...rest } = state;
  const next = { ...rest, samples: [...state.samples, { ...sample }].slice(-sampleLimit),
    failureStreak: sample.ok ? 0 : state.failureStreak + 1, successStreak: sample.ok ? state.successStreak + 1 : 0 };
  check(integer(next.failureStreak) && integer(next.successStreak), 'streak overflow');
  let transition = null;
  const current = active(state) ? state.incidents.at(-1) : null;
  if (current && sample.ok && next.successStreak >= recoveries) {
    next.incidents = state.incidents.with(-1, { ...current, resolvedAt: sample.at });
    transition = 'resolved';
  } else if (!sample.ok) {
    const prior = current ? evidence(current) : state.failureStreak ? pending(state) : null;
    const run = addFailure(prior, sample);
    // From the first observation of this evidence onward, retention pins its
    // witnesses. Timing-only pins do not cover a version learned later.
    const cutoff = !prior || (prior.version === null && run.version !== null) ? state.prunedThrough : prior.prunedThrough;
    if (cutoff !== undefined) run.prunedThrough = cutoff;
    if (current || next.failureStreak >= failures) {
      const { conflict, ...observed } = run;
      const incident = { id: `incident-${run.startedAt}`, ...observed, openedAt: current?.openedAt ?? sample.at,
        resolvedAt: null, failures: current ? current.failures + 1 : next.failureStreak,
        attribution: attribution(state.deployments, run) };
      check(integer(incident.failures), 'incident failure count');
      if (current) next.incidents = state.incidents.with(-1, incident);
      else {
        next.incidents = [...state.incidents, incident].slice(-100);
        if (state.incidents.length === 100) next.repairs = state.repairs.filter(r => r.incidentId !== state.incidents[0].id);
        transition = 'opened';
      }
    } else if (next.failureStreak > sampleLimit || state.prunedThrough !== undefined) {
      // The samples alone cannot reconstruct the cutoff at observation time.
      next.failureRun = run;
    }
  }
  next.status = statusOf(next);
  return { state: next, transition, incidentId: transition ? next.incidents.at(-1).id : null };
}

const secret = /\b(?:bearer|token|password|secret|api[_-]?key)\s*[:= ]|\b(?:sk-|gh[pousr]_|github_pat_|AKIA\w{16})|-----BEGIN /i;
const excluded = /^(?:node_modules|(?:__)?(?:tests?|fixtures?)(?:__)?)$/i;
const device = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
function safeFile(file) {
  return typeof file === 'string' && file.length <= 240 && isSourcePath(file) &&
    !/\.d\.m?ts$|(?:^|[/.])(?:test|spec)\./i.test(file) && file.split('/').every(part =>
      /^[\w@\[\]][\w@.\[\]-]*$/.test(part) && !part.endsWith('.') && !excluded.test(part) && !device.test(part));
}

function validateRepair(r, state) {
  exact(r, 'id incidentId deploymentId at status model file reason', 'repair');
  check(id(r.id) && id(r.incidentId) && id(r.deploymentId) && timestamp(r.at), 'repair id or time');
  check(['pending', 'verified', 'applied', 'failed'].includes(r.status), 'repair status');
  check(safeFile(r.file), 'repair source path');
  check(label(r.model) && /^[\w./:@+-]+$/.test(r.model) && label(r.reason, 256) &&
    !/[{}<>`=]|@@|\+\+\+|---/.test(r.reason) && !secret.test(r.model) && !secret.test(r.reason), 'repair metadata');
  const incident = state.incidents.find(i => i.id === r.incidentId);
  const d = state.deployments.find(item => item.id === r.deploymentId);
  // A later import or conflicting probe may have superseded a historical match.
  check(incident && d && r.at >= incident.openedAt && d.at <= incident.startedAt &&
    (matches(d, incident.version) || evidence(incident).conflict), 'repair relationship');
  check(incident.prunedThrough === undefined || d.at > incident.prunedThrough, 'repair deployment: unproven version match');
  return incident;
}

export function recordRepair(state, repair) {
  validateState(state);
  const incident = validateRepair(repair, state);
  const previous = state.repairs.find(r => r.id === repair.id);
  if (isDeepStrictEqual(previous, repair)) return state;
  // After evidence changes the caller may close a claim or reconcile a branch
  // it already validated against the verified patch, never start a new repair.
  const canceled = previous?.status === 'pending' && repair.status === 'failed';
  const reconciled = previous?.status === 'verified' && repair.status === 'applied';
  check(canceled || reconciled || (incident.attribution.kind === 'version' && incident.attribution.deploymentId === repair.deploymentId),
    'repair deployment: current version match required');
  if (previous) {
    check(['incidentId', 'deploymentId', 'file', 'model'].every(k => previous[k] === repair[k]) &&
      repair.at >= previous.at, 'repair identity or order');
    check((previous.status === 'pending' && repair.status !== 'pending') || reconciled, 'repair status transition');
  }
  const repairs = [...state.repairs.filter(r => r.id !== repair.id), { ...repair }].sort(chronological).slice(-100);
  return { ...state, repairs };
}

function bounded(items, limit, field) {
  check(Array.isArray(items) && Object.getPrototypeOf(items) === Array.prototype && items.length <= limit &&
    Reflect.ownKeys(items).length === items.length + 1, field);
  for (let i = 0; i < items.length; i++) check(dataField(items, i), `${field} entry`);
}

function history(items, field, validate) {
  const seen = new Set();
  for (const [i, item] of items.entries()) {
    validate(item);
    check(!seen.has(item.id), `${field} duplicate id`);
    if (i) check(chronological(items[i - 1], item) < 0, `${field} order`);
    seen.add(item.id);
  }
}

function validateEvidence(run, samples, count) {
  check(timestamp(run.startedAt) && (run.version === null || label(run.version)) &&
    typeof run.conflict === 'boolean' && (!run.conflict || run.version === null), 'failure evidence');
  // Use the stream's cutoff, not the subset of probes that falls inside this incident.
  const visible = samples.filter(s => !s.ok && s.at >= run.startedAt && s.at < (run.resolvedAt ?? Infinity));
  check(integer(count) && count > 0 && (!run.conflict || count >= 2), 'incident failure count');
  const missing = count - visible.length;
  const observed = visible.reduce(addFailure, null);
  if (run.startedAt < samples[0].at) {
    check(samples.length === sampleLimit && missing > 0 && missing <= samples[0].at - run.startedAt, 'incident failure history');
    check(run.conflict || (!observed?.conflict && (observed?.version == null || run.version === observed.version)),
      'incident version evidence');
  } else {
    check(missing === 0 && observed?.startedAt === run.startedAt && run.version === observed.version &&
      run.conflict === observed.conflict, 'incident failure history');
  }
}

function validateIncident(i, state, index) {
  exactWithCutoff(i, 'id startedAt openedAt resolvedAt version failures attribution', 'incident');
  exact(i.attribution, 'kind deploymentId ageMs reason', 'attribution');
  const { samples, incidents, deployments } = state;
  const prior = incidents[index - 1];
  const end = i.resolvedAt ?? samples.at(-1)?.at;
  check(timestamp(i.startedAt) && i.id === `incident-${i.startedAt}` && timestamp(i.openedAt) && i.startedAt <= i.openedAt &&
    (!prior || (prior.resolvedAt !== null && prior.resolvedAt < i.startedAt)) && timestamp(end) && i.openedAt <= end &&
    (i.resolvedAt === null || (timestamp(i.resolvedAt) && i.openedAt < end && end <= samples.at(-1)?.at)), 'incident timeline');
  const run = evidence(i);
  validateEvidence({ ...run, resolvedAt: i.resolvedAt }, samples, i.failures);
  check(samples.findLast(s => s.at < i.startedAt)?.ok !== false &&
    (i.openedAt < samples[0].at || samples.some(s => s.at === i.openedAt)) &&
    !samples.some(s => s.at >= i.startedAt && s.at <= i.openedAt && s.ok) &&
    (i.resolvedAt === null || end < samples[0].at || samples.some(s => s.at === end && s.ok)), 'incident probes');
  check(i.failures >= (i.startedAt === i.openedAt ? 1 : 2) && i.failures <= end - i.startedAt + (i.resolvedAt === null ? 1 : 0) &&
    (i.resolvedAt !== null || i.failures >= state.failureStreak), 'incident failure count');
  check(isDeepStrictEqual(i.attribution, attribution(deployments, run)), 'incident attribution');
}

export function validateState(state) {
  const summary = state != null && Object.hasOwn(state, 'failureRun');
  exactWithCutoff(state, 'schemaVersion service environment status failureStreak successStreak deployments incidents samples repairs' +
    (summary ? ' failureRun' : ''), 'state');
  scope(state);
  check(state.schemaVersion === 1, 'state schema version');
  const { samples, deployments, incidents, repairs, failureStreak, successStreak } = state;
  bounded(samples, sampleLimit, 'samples');
  bounded(deployments, 500, 'deployments');
  bounded(incidents, 100, 'incidents');
  bounded(repairs, 100, 'repairs');
  let streak = 0;
  for (const [index, sample] of samples.entries()) {
    validateSample(sample);
    const prior = samples[index - 1];
    check(!prior || prior.at < sample.at, 'sample order');
    streak = prior?.ok === sample.ok ? streak + 1 : 1;
  }
  const ok = samples.at(-1)?.ok;
  const count = ok ? successStreak : failureStreak;
  check(integer(failureStreak) && integer(successStreak) && (ok ? failureStreak : successStreak) === 0 &&
    (count === streak || (streak === sampleLimit && count > streak && count - streak <= samples[0].at)), 'sample streaks');
  history(deployments, 'deployments', d => validateDeployment(d, state));
  for (const [index, incident] of incidents.entries()) validateIncident(incident, state, index);
  check(state.status === statusOf(state), 'state status');
  const pruned = state.prunedThrough !== undefined;
  check(summary === (state.status === 'degraded' && (failureStreak > sampleLimit || pruned)), 'pending failure summary');
  if (summary) {
    exactWithCutoff(state.failureRun, 'startedAt version conflict', 'pending failure summary');
    validateEvidence(state.failureRun, samples, failureStreak);
    check(!incidents.length || state.failureRun.startedAt > incidents.at(-1).resolvedAt, 'pending failure time');
  }
  let cutoff = -1;
  for (const run of summary ? [...incidents, state.failureRun] : incidents) {
    check((run.prunedThrough ?? -1) >= cutoff, 'pruning order');
    cutoff = run.prunedThrough ?? -1;
  }
  check(cutoff <= (state.prunedThrough ?? -1) && (!pruned || state.prunedThrough <= deployments.at(-1)?.at), 'deployment pruning time');
  history(repairs, 'repairs', r => validateRepair(r, state));
  return state;
}
