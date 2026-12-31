import { createHash } from 'node:crypto';
import { openRepository } from '../git.mjs';
import { printable } from '../output.mjs';
import { writeHtml } from '../report-file.mjs';
import { githubDeployments } from './deployments.mjs';
import { initialState, observe, recordDeployment, validateState } from './model.mjs';
import { opsHelp, parseOps } from './options.mjs';
import { watch } from './probe.mjs';
import { openStore } from './store.mjs';
import { expireClaims, repairIncident, validateRepairOptions } from './repair.mjs';
import { formatState, renderIncidents } from './screen.mjs';
import { startDashboard } from './dashboard.mjs';

export function serviceStore({ directory, scope }) {
  const store = openStore(directory, scope, { initial: () => initialState(scope), validate: validateState });
  return {
    ...store,
    read: () => expireClaims(store.read()),
    update: fn => store.update(s => expireClaims(fn(expireClaims(s)))),
  };
}

function manualDeployment({ cwd, scope, ref, version, at, id }) {
  const repository = openRepository(cwd);
  try {
    const sha = repository.resolve(ref);
    const release = version ?? sha;
    const key = createHash('sha256').update(JSON.stringify([sha, release, at ?? null])).digest('hex').slice(0, 20);
    return { id: id ?? 'deploy-' + key, ...scope, sha, version: release, at: at ?? Date.now(), source: 'manual' };
  } finally { repository.dispose(); }
}

export async function deploy(store, options) {
  const incoming = options.github
    ? await githubDeployments(options.github, { ...options.scope, limit: options.limit })
    : { deployments: [manualDeployment(options)], scanned: 1, truncated: false };
  let recorded = [];
  const state = await store.update(previous => {
    let current = previous;
    for (const item of incoming.deployments) {
      const known = current.deployments.find(d => d.id === item.id);
      // A repeated command without an explicit time refers to the original event.
      const deployment = known && !options.github && options.at === undefined ? { ...item, at: known.at } : item;
      current = recordDeployment(current, deployment);
    }
    const ids = new Set(previous.deployments.map(d => d.id));
    recorded = current.deployments.filter(d => !ids.has(d.id));
    return current;
  });
  return { ...options.scope, ...incoming, deployments: state.deployments.filter(d =>
    incoming.deployments.some(item => item.id === d.id)), recorded: recorded.length, total: state.deployments.length };
}

function print(format, event) {
  if (format === 'json') {
    process.stdout.write(JSON.stringify(event) + '\n');
    return;
  }
  const line = s => process.stdout.write(printable(s) + '\n');
  if (event.type === 'dashboard') return line('Local dashboard  ' + event.url);
  if (event.type === 'sample') {
    const { sample, status, incidentId, transition, attribution } = event;
    line(`${new Date(sample.at).toISOString()}  ${status.toUpperCase()}  ${sample.status ?? sample.error}  ${sample.latencyMs}ms` +
      (sample.version ? `  ${sample.version}` : ''));
    if (transition) {
      line(`${incidentId}  ${transition.toUpperCase()}`);
      if (attribution) line(`Candidate  ${attribution.deploymentId ?? 'none'}  ${attribution.reason}`);
    }
    return;
  }
  if (event.type === 'repair') {
    line(`${event.repair.status.toUpperCase()}  ${event.repair.reason}`);
    line(`Patch  ${event.patch}`);
    if (event.branch) line(`Local branch  ${event.branch}  ${event.commit}`);
    return;
  }
  if (event.type === 'deploy') {
    line(`${event.service} / ${event.environment}  ${event.recorded} new · ${event.total} stored`);
    for (const d of event.deployments) line(`${new Date(d.at).toISOString()}  ${d.version}  ${d.sha.slice(0, 12)}  ${d.id}`);
    if (event.truncated) line('History may contain earlier records outside this scan.');
    return;
  }
  line(event.message);
}

export async function monitor(store, options, { signal, emit, repair = repairIncident } = {}) {
  if (options.fix) validateRepairOptions(options.fix);
  const send = emit ?? (event => print(options.format, event));
  const running = new Set();
  let failed = false;
  let lastAttempt;
  const dashboard = options.port === undefined ? null : await startDashboard(store, options.port);
  try {
    if (dashboard) send({ type: 'dashboard', url: dashboard.url });
    await watch({ ...options.probe, signal, onSample: async sample => {
      let result;
      const state = await store.update(previous => {
        result = observe(previous, sample, options.thresholds);
        return result.state;
      });
      const { transition } = result;
      const incident = state.incidents.at(-1);
      const incidentId = result.incidentId ?? (incident?.resolvedAt === null ? incident.id : null);
      send({ type: 'sample', ...options.scope, sample, status: state.status, transition, incidentId,
        ...(incidentId ? { attribution: incident.attribution } : {}) });
      if (state.status !== 'incident' || !options.fix) return;
      if (incident.attribution.kind !== 'version') {
        if (transition === 'opened') send({ type: 'repair-skipped', incidentId,
          message: 'Repair deferred until a failing version matches a recorded release.' });
        return;
      }
      // An imported deployment may arrive after the alarm opens. Claim it on
      // the next failing probe, at most once even after a watcher restart.
      if (running.size || lastAttempt === incidentId || state.repairs.some(r => r.incidentId === incidentId)) return;
      lastAttempt = incidentId;
      // Do not stall health probes during model inference or test execution.
      send({ type: 'repair-started', incidentId, message: 'Starting repair verification for ' + incidentId });
      const job = repair({ ...options.fix, store, incidentId, signal })
        .then(data => send({ type: 'repair', ...data }))
        .catch(() => {
          failed = true;
          send({ type: 'repair-failed', incidentId, message: 'Repair stopped. Inspect the incident report.' });
        }).finally(() => running.delete(job));
      running.add(job);
    } });
  } finally {
    await Promise.allSettled([...running]);
    await dashboard?.close();
  }
  if (signal?.aborted) return 130;
  if (failed) return 2;
  return store.read().status === 'healthy' ? 0 : 1;
}

export async function runOps(argv) {
  const options = parseOps(argv);
  if (options.help) {
    process.stdout.write(opsHelp);
    return 0;
  }
  const { command, format } = options;
  const store = command === 'demo' ? null : serviceStore(options);
  if (command === 'deploy') {
    print(format, { type: 'deploy', ...await deploy(store, options) });
    return 0;
  }
  if (command === 'watch' || command === 'repair') {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      if (command === 'watch') return await monitor(store, options, { signal: controller.signal });
      const data = await repairIncident({ ...options.fix, store, signal: controller.signal });
      print(format, { type: 'repair', ...data });
      return 0;
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
  const replay = command === 'demo' ? await (await import('./replay.mjs')).createReplay() : null;
  const state = replay ? replay.frames.at(-1).state : store.read();
  if (options.html) {
    writeHtml(options.html, renderIncidents(state, { replay }), options.force);
    process.stderr.write(`Saved ${printable(options.html)}\n`);
  }
  process.stdout.write(formatState(state, format, { replay }));
  return 0;
}
