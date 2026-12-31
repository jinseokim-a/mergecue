import { GitHubError, githubToken, matchesRepository, request, validateRepository, validSha } from '../github.mjs';

const statusLimit = 100;
const states = new Set(['waiting', 'queued', 'pending', 'in_progress', 'success', 'failure', 'error', 'inactive']);

function validLabel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && [...value].length <= 100;
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function timestamp(value) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) {
    const at = Date.parse(value);
    // Date.parse can roll impossible calendar dates into the next month.
    if (at >= 0 && new Date(at).toISOString().slice(0, 19) === value.slice(0, 19)) return at;
  }
  throw new GitHubError('Invalid GitHub deployment timestamp.');
}

// Response URLs are optional identity checks, never request targets.
function checkUrl(repository, url, suffix = '') {
  if (url === undefined) return;
  const prefix = 'https://api.github.com/repos/';
  if (typeof url !== 'string' || !url.startsWith(prefix) || !url.endsWith(suffix) ||
      !matchesRepository(repository, url.slice(prefix.length, url.length - suffix.length))) {
    throw new GitHubError('GitHub returned a mismatched repository or deployment URL.');
  }
}

function checkRepository(repository, row) {
  if (row.repository !== undefined && !matchesRepository(repository, row.repository?.full_name)) {
    throw new GitHubError('GitHub returned a mismatched deployment repository.');
  }
  checkUrl(repository, row.repository_url);
}

function uniqueDeployments(repository, rows) {
  const seen = new Map();
  for (const row of rows) {
    const sha = typeof row?.sha === 'string' ? row.sha.toLowerCase() : '';
    if (!validId(row?.id) || !validSha(sha) || !validLabel(row.environment)) {
      throw new GitHubError('Invalid GitHub deployment ID, SHA or environment.');
    }
    const { id, environment } = row;
    checkRepository(repository, row);
    checkUrl(repository, row.url, `/deployments/${id}`);
    const created = row.created_at === undefined ? undefined : timestamp(row.created_at);
    const prior = seen.get(id);
    if (prior && (prior.sha !== sha || prior.environment !== environment || prior.created !== created)) {
      throw new GitHubError('Conflicting GitHub deployment data for the same ID.');
    }
    seen.set(id, { id, sha, environment, created });
  }
  return seen.values();
}

function firstSuccess(repository, deployment, statuses) {
  const path = `/deployments/${deployment.id}`;
  const seen = new Map();
  let first = Infinity;
  for (const status of statuses) {
    if (!states.has(status?.state)) throw new GitHubError('Invalid GitHub deployment status.');
    if ((status.environment !== undefined && status.environment !== deployment.environment) ||
        (status.deployment_id !== undefined && status.deployment_id !== deployment.id)) {
      throw new GitHubError('GitHub returned a mismatched deployment status.');
    }
    checkRepository(repository, status);
    checkUrl(repository, status.deployment_url, path);
    // Each success status records a completion, even if later marked inactive.
    const success = status.state === 'success';
    const at = success || status.created_at !== undefined ? timestamp(status.created_at) : undefined;
    if (at !== undefined && deployment.created !== undefined && at < deployment.created) {
      throw new GitHubError('GitHub status predates its deployment.');
    }
    if (status.id !== undefined || status.url !== undefined) {
      if (!validId(status.id)) throw new GitHubError('Invalid GitHub deployment status ID.');
      checkUrl(repository, status.url, `${path}/statuses/${status.id}`);
      const prior = seen.get(status.id);
      if (prior && (prior.state !== status.state || prior.at !== at)) {
        throw new GitHubError('Conflicting GitHub status data for the same ID.');
      }
      seen.set(status.id, { state: status.state, at });
    }
    if (success) first = Math.min(first, at);
  }
  return first;
}

export async function githubDeployments(repository, options) {
  validateRepository(repository);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new GitHubError('Invalid GitHub deployment options.');
  }
  const { service, environment, limit = 10 } = options;
  if (!validLabel(service) || !validLabel(environment)) {
    throw new GitHubError('Invalid deployment service or environment.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new GitHubError('Deployment limit must be an integer from 1 to 20.');
  }
  const token = githubToken();
  const path = `${repository}/deployments`;
  const query = new URLSearchParams({ environment, per_page: limit });
  const rows = await request(`${path}?${query}`, token, 'deployment history');
  if (!Array.isArray(rows) || rows.length > limit) throw new GitHubError('Invalid GitHub deployment list.');
  const deployments = [];
  // One page per endpoint. Even a full page of duplicates can hide older history.
  let truncated = rows.length === limit;
  for (const deployment of uniqueDeployments(repository, rows)) {
    if (deployment.environment !== environment) continue;
    const { id, sha } = deployment;
    const statuses = await request(`${path}/${id}/statuses?per_page=${statusLimit}`, token, 'deployment statuses');
    if (!Array.isArray(statuses) || statuses.length > statusLimit) {
      throw new GitHubError('Invalid GitHub deployment status list.');
    }
    if (statuses.length === statusLimit) truncated = true;
    const at = firstSuccess(repository, deployment, statuses);
    if (Number.isFinite(at)) {
      deployments.push({ id: `gh-${id}`, service, environment, version: sha, sha, at, source: 'github' });
    }
  }
  deployments.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { deployments, scanned: rows.length, truncated };
}
