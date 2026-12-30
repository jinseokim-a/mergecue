import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, isAbsolute, resolve } from 'node:path';

class GitHubError extends Error {
  name = 'GitHubError';
}

const repositoryPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;

function selection(repository, numbers) {
  if (typeof repository !== 'string' || !repositoryPattern.test(repository) ||
      /\/(?:\.|\.\.)$|\.git$/i.test(repository)) {
    throw new GitHubError('Expected a GitHub repository in OWNER/REPO form, not a URL or path.');
  }
  if (!Array.isArray(numbers) || numbers.length < 1 || numbers.length > 20) {
    throw new GitHubError('Select 1 to 20 GitHub pull requests.');
  }
  // Snapshot the selection before the first request yields to the caller.
  const ids = [...numbers];
  if (ids.some(id => typeof id !== 'string' || !/^[1-9][0-9]{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new GitHubError('Use positive pull request numbers without # or leading zeros.');
  }
  if (new Set(ids).size !== ids.length) throw new GitHubError('Select each pull request only once.');
  return ids;
}

function httpFailure(status, id) {
  let hint = 'Check the repository and try again.';
  if (status === 404) hint = 'Check OWNER/REPO, the PR number and repository access.';
  if (status === 401) hint = 'Check MERGECUE_GITHUB_TOKEN.';
  if (status === 403 || status === 429) hint = 'Check access or rate limits and retry later.';
  return new GitHubError(`GitHub returned HTTP ${status} for PR #${id}. ${hint}`);
}

async function requestPull(repository, id, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'MergeCue',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const signal = AbortSignal.timeout(15_000);
  try {
    const response = await fetch(`https://api.github.com/repos/${repository}/pulls/${id}`, {
      method: 'GET', headers, redirect: 'error', credentials: 'omit', signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw httpFailure(response.status, id);
    }
    // Count decoded bytes, not Content-Length: the response may be compressed.
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 2 * 1024 * 1024) throw new GitHubError(`GitHub response for PR #${id} exceeds 2 MiB.`);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    // Neither transport errors nor JSON parse errors are safe to print verbatim.
    if (error instanceof GitHubError) throw error;
    if (signal.aborted) throw new GitHubError(`GitHub request for PR #${id} timed out. Retry later.`);
    if (error instanceof SyntaxError) throw new GitHubError(`Invalid JSON from GitHub for PR #${id}.`);
    throw new GitHubError(`Cannot read PR #${id} from GitHub. Check connectivity and OWNER/REPO; redirects are disabled.`);
  }
}

function validSha(sha) {
  return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) && !/^0+$/.test(sha);
}

async function readPulls(repository, ids, token) {
  const pulls = [];
  for (const id of ids) {
    const pr = await requestPull(repository, id, token);
    const base = pr?.base;
    const name = base?.repo?.full_name;
    if (pr?.number !== Number(id) || typeof name !== 'string' || !repositoryPattern.test(name) ||
        name.toLowerCase() !== repository.toLowerCase()) {
      throw new GitHubError(`GitHub returned a mismatched repository or PR number for #${id}.`);
    }
    if (pr.state !== 'open' || pr.merged === true) throw new GitHubError(`PR #${id} is not open.`);
    if (!validSha(base.sha) || !validSha(pr.head?.sha) || typeof base.ref !== 'string' ||
        !base.ref.isWellFormed() || base.ref.length > 1024 || base.ref.includes('\0') || base.ref.startsWith('-')) {
      throw new GitHubError(`Invalid GitHub base branch or commit SHA for PR #${id}.`);
    }
    if (pulls.length && base.ref !== pulls[0].base.ref) {
      throw new GitHubError(`PR #${id} targets a different branch. Select PRs with the same base branch.`);
    }
    if (pulls.length && base.sha !== pulls[0].base.sha) {
      throw new GitHubError('The base branch moved between GitHub requests. Retry the analysis.');
    }
    pulls.push({ id, base: { ref: base.ref, sha: base.sha }, sha: pr.head.sha });
  }
  return pulls;
}

function isolatedGit(cwd) {
  const env = {
    PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
    HOME: cwd, LC_ALL: 'C', GIT_DIR: cwd,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  };
  const config = [
    '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false',
    '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
    '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=30', '-c', 'fetch.fsckObjects=true',
  ];
  return (args, failure, auth) => {
    const command = args[0];
    const transport = command === 'fetch' ? { GIT_ALLOW_PROTOCOL: 'https', ...auth } : { GIT_ALLOW_PROTOCOL: '' };
    let result;
    try {
      result = childProcess.spawnSync('git', [...config, ...args], {
        cwd, env: { ...env, ...transport }, encoding: 'utf8', timeout: command === 'fetch' ? 120_000 : 15_000,
        killSignal: 'SIGKILL', maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      throw new GitHubError(`Cannot start git ${command}. Check your Git installation.`);
    }
    if (result.error?.code === 'ENOENT') throw new GitHubError('Install Git and make sure it is on PATH.');
    if (result.error?.code === 'ETIMEDOUT') throw new GitHubError(`git ${command} timed out. Retry the analysis.`);
    if (result.error || result.status !== 0) throw new GitHubError(failure);
    return result.stdout.trim();
  };
}

function fetchAuth(token) {
  if (!token) return {};
  // Never put the credential in a URL, command line or repository config.
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

function verifyCommit(git, branch, sha) {
  const actual = git(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
    `Cannot resolve ${branch} to a commit. Check that the PRs are still open and retry.`);
  if (actual !== sha) throw new GitHubError(`${branch} moved since the GitHub request. Retry the analysis.`);
}

export async function fetchPullRequests(repository, numbers) {
  const ids = selection(repository, numbers);
  const token = process.env.MERGECUE_GITHUB_TOKEN;
  if (token && (token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token))) {
    throw new GitHubError('Invalid MERGECUE_GITHUB_TOKEN. Check for whitespace or unexpected characters.');
  }
  const pulls = await readPulls(repository, ids, token);
  const { base } = pulls[0];
  const cwd = mkdtempSync(resolve(tmpdir(), 'mergecue-github-'));
  let disposed = false;
  function dispose() {
    if (disposed) return;
    rmSync(cwd, { recursive: true, force: true });
    disposed = true;
  }
  try {
    const git = isolatedGit(cwd);
    git(['init', '--bare', '--quiet', '--template=', '--initial-branch=base', '.'],
      'Cannot initialize a temporary bare Git repository.');
    git(['check-ref-format', `refs/heads/${base.ref}`], 'GitHub returned an invalid base branch name.');
    // Use GitHub's pull refs even for forks. No checkout, tag following, submodules or shallow history.
    git(['fetch', '--quiet', '--atomic', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--no-auto-maintenance', '--', `https://github.com/${repository}.git`,
      `refs/heads/${base.ref}:refs/heads/base`,
      ...ids.map(id => `refs/pull/${id}/head:refs/heads/pr/${id}`),
    ], 'Cannot fetch from GitHub. Check access, the repository name and whether the base or PR refs moved.', fetchAuth(token));
    verifyCommit(git, 'base', base.sha);
    for (const { id, sha } of pulls) {
      verifyCommit(git, `pr/${id}`, sha);
      git(['merge-base', 'refs/heads/base', `refs/heads/pr/${id}`],
        `No common ancestor for PR #${id} and the base. Check for unrelated histories.`);
    }
    return { cwd, base: 'base', baseBranch: base.ref, refs: ids.map(id => `pr/${id}`), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
