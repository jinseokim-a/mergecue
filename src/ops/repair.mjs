import { randomUUID } from 'node:crypto';
import { openRepository } from '../git.mjs';
import { requestEdit, requireCommand, validateCommand } from './adviser.mjs';
import { recordRepair } from './model.mjs';
import * as patches from './patch.mjs';
import { readReceipt, saveReceipt } from './receipts.mjs';
import { runTest, validateTestPath } from './runner.mjs';
import { verifyEdit } from './verify.mjs';

export function validateRepairOptions({ cwd, file, test, command }) {
  if (!cwd || !file) throw new Error('Repair requires an explicit --repo and --file.');
  patches.validateRepairPath(file);
  if (test !== undefined) validateTestPath(test);
  validateCommand(command);
}

function matchedDeployment(state, incidentId) {
  const incident = state.incidents.find(i => i.id === incidentId);
  if (!incident) throw new Error('Incident not found in this service and environment.');
  if (incident.resolvedAt !== null || state.status !== 'incident') {
    throw new Error('Repair requires an open incident that is still failing.');
  }
  const { kind, deploymentId } = incident.attribution;
  const deployment = state.deployments.find(d => d.id === deploymentId);
  if (kind !== 'version' || !deployment) {
    throw new Error('Repair requires an exact failing-probe version or commit match.');
  }
  return deployment;
}

const staleAfter = 15 * 60_000;

// A killed process cannot finish its own claim. Make stale attempts visible
// even on a read, and durably close them at the next state transaction.
export function expireClaims(state, now = Date.now()) {
  for (const prior of state.repairs) {
    if (prior.status !== 'pending') continue;
    const incident = state.incidents.find(i => i.id === prior.incidentId);
    const stale = now - prior.at >= staleAfter;
    if (stale || incident?.resolvedAt !== null || incident.attribution.deploymentId !== prior.deploymentId) {
      state = recordRepair(state, { ...prior, status: 'failed', at: Math.max(now, prior.at),
        reason: stale ? 'Previous repair timed out.' : 'The incident closed or the deployment evidence changed.' });
    }
  }
  return state;
}

function claim(state, request) {
  const deployment = matchedDeployment(state, request.incidentId);
  for (const prior of state.repairs) {
    if (prior.incidentId !== request.incidentId || prior.deploymentId !== deployment.id) continue;
    if (prior.status === 'pending') throw new Error('Repair already in progress.');
    if (prior.status !== 'failed' && prior.file === request.file) {
      throw new Error('A verified repair already exists. Use --branch to apply its saved patch locally.');
    }
  }
  return recordRepair(state, {
    id: request.id, incidentId: request.incidentId, deploymentId: deployment.id, at: Date.now(),
    file: request.file, model: request.command ? 'external-command' : 'in-process',
    status: 'pending', reason: 'Reproducing the failure and checking the proposed edit.',
  });
}

function snapshots(cwd, sha, test) {
  const repo = openRepository(cwd);
  try {
    if (repo.resolve(sha) !== sha) throw new Error('Deployed commit mismatch.');
    return { files: repo.sources(sha), runtimeFiles: test ? repo.runtimeFiles(sha) : undefined };
  } finally { repo.dispose(); }
}

function ensureCurrent(state, claim, deployment) {
  const live = matchedDeployment(state, claim.incidentId);
  const status = state.repairs.find(r => r.id === claim.id)?.status;
  if (status !== claim.status || deployment.id !== live.id || deployment.sha !== live.sha) {
    throw new Error('The active repair or its deployment changed. No new edit will be sent.');
  }
}

async function publishBranch(store, verified, change, saved, signal, existing = null) {
  let created;
  const updated = await store.update(state => {
    signal?.throwIfAborted();
    const prior = state.repairs.find(r => r.id === verified.id);
    if (!prior || !['applied', 'verified'].includes(prior.status)) throw new Error('The repair record changed.');
    // A crash after update-ref but before fsync can leave a valid branch with
    // a verified-only record. Reconcile only after checking the entire diff.
    if (existing) {
      created = patches.findRepairBranch({ ...change, patch: saved.diff });
      if (!created || created.commit !== existing.commit) throw new Error('The repair branch changed.');
    } else {
      ensureCurrent(state, verified, { id: verified.deploymentId, sha: change.sha });
    }
    if (prior.status === 'applied') return state;
    const next = recordRepair(state, { ...prior, status: 'applied', at: Math.max(prior.at, Date.now()),
      reason: prior.reason + ' Local branch only.' });
    if (!created) created = patches.createRepairBranch(change);
    return next;
  });
  return { repair: updated.repairs.find(r => r.id === verified.id), patch: saved.patch, ...created };
}

async function resume(options, prior, state, run) {
  const { store, file, cwd, signal, test } = options;
  const deployment = state.deployments.find(d => d.id === prior.deploymentId);
  const change = { cwd, file, id: prior.id, sha: deployment.sha };
  const saved = readReceipt(store.artifacts, { ...change, test });
  const input = { ...change, patch: saved.diff };
  const existing = patches.findRepairBranch(input);
  if (existing) return publishBranch(store, prior, change, saved, signal, existing);
  if (prior.status === 'applied') throw new Error('The recorded local branch is missing. Inspect Git history.');
  ensureCurrent(state, prior, deployment);
  const restored = patches.stagedRepairSource(input);
  const edit = await verifyEdit({ ...snapshots(cwd, deployment.sha, test), file, test, signal, run, restored });
  return publishBranch(store, prior, { ...change, before: edit.before, after: edit.after }, saved, signal);
}

// Claim before inference, recheck before sending source and before publication.
// A patch is an artifact. It is never evidence of service recovery.
export async function repairIncident(options, { propose = requestEdit, run = runTest } = {}) {
  validateRepairOptions(options);
  const { store, cwd, incidentId, file, test, command, branch, signal } = options;
  signal?.throwIfAborted();
  if (branch) {
    const state = store.read();
    const prior = state.repairs.findLast(r => r.incidentId === incidentId && r.file === file &&
      ['verified', 'applied'].includes(r.status));
    if (prior) return resume(options, prior, state, run);
  }
  // Applying an existing verified patch above needs no provider.
  if (propose === requestEdit) requireCommand(command);
  const id = 'fix-' + randomUUID().replaceAll('-', '').slice(0, 20);
  const claimed = await store.update(s => claim(s, { id, incidentId, file, command }));
  const pending = claimed.repairs.find(r => r.id === id);
  const deployment = matchedDeployment(claimed, incidentId);
  const finish = (status, reason) => ({ ...pending, status, reason, at: Math.max(pending.at, Date.now()) });
  let phase = 'Cannot read the deployed commit from the selected repository.';
  try {
    const files = snapshots(cwd, deployment.sha, test);
    phase = 'The failure could not be reproduced or the proposed edit did not pass verification.';
    const edit = await verifyEdit({
      ...files, file, test, signal, run,
      propose: async context => {
        phase = 'The incident or deployment changed before the AI request.';
        ensureCurrent(store.read(), pending, deployment);
        signal?.throwIfAborted();
        phase = 'The AI provider did not return a usable edit.';
        const response = await propose(context, { command, signal });
        phase = 'The proposed edit did not pass verification.';
        return response;
      },
    });
    signal?.throwIfAborted();
    const change = { cwd, sha: deployment.sha, file, id, before: edit.before, after: edit.after };
    phase = 'Could not render the verified patch.';
    const diff = patches.makePatch(change);
    phase = 'The incident or deployment changed before the repair could be saved.';
    let patch;
    const finalized = await store.update(state => {
      signal?.throwIfAborted();
      ensureCurrent(state, pending, deployment);
      const next = recordRepair(state, finish('verified', edit.reason));
      phase = 'Could not store the verified patch.';
      patch = saveReceipt(store.artifacts, change, test, diff);
      return next;
    });
    const repair = finalized.repairs.find(r => r.id === id);
    if (branch) return await publishBranch(store, repair, change, { patch, diff }, signal);
    return { repair, patch };
  } catch (error) {
    const reason = signal?.aborted ? 'Repair canceled.' : phase;
    await store.update(state => {
      const current = state.repairs.find(r => r.id === id);
      if (!current || current.status !== 'pending') return state;
      return recordRepair(state, finish('failed', reason));
    });
    if (signal?.aborted) throw new Error(reason);
    throw error;
  }
}
