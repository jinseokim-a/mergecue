import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve as absolute } from 'node:path';
import { isConfigPath } from './paths.mjs';

const MiB = 1024 * 1024;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

class GitError extends Error {
  constructor(message) {
    super(message.replaceAll(new RegExp(controls, 'gu'), ' ').slice(0, 600));
    this.name = 'GitError';
  }
}

// Allowlist rather than trying to enumerate every Git override (including trace
// files, alternates, config injection, index, templates and executable paths).
function environment() {
  return {
    PATH: process.env.PATH?.split(':').filter(isAbsolute).join(':') || '/usr/bin:/bin',
    LC_ALL: 'C', HOME: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'MergeCue', GIT_COMMITTER_NAME: 'MergeCue',
    GIT_AUTHOR_EMAIL: 'mergecue@example.invalid', GIT_COMMITTER_EMAIL: 'mergecue@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
}

// Bound each synchronous command, including tree listings and conflict paths.
function git(repo, args, { input, allowOne = false, label = `git ${args[0]}` } = {}) {
  const flags = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
  const result = spawnSync('git', [...flags, ...args], {
    cwd: repo.cwd, env: repo.env, input, maxBuffer: 16 * MiB, timeout: 60_000, killSignal: 'SIGKILL',
  });
  const { error, status, stderr, signal } = result;
  if (error || (status !== 0 && !(allowOne && status === 1))) {
    const reason = error?.code === 'ENOBUFS' ? 'output exceeds 16 MiB' :
      error?.code || signal || stderr.toString().trim() || `exit ${status}`;
    throw new GitError(`${label} failed: ${reason}`);
  }
  return result;
}

function utf8(buffer, label) {
  if (!isUtf8(buffer)) throw new GitError(`Invalid UTF-8 in ${label}`);
  return buffer.toString('utf8');
}

function discover(source) {
  const { stdout } = git(source, ['rev-parse', '--show-object-format', '--path-format=absolute', '--git-path', 'objects']);
  const info = /^(sha1|sha256)\n(\/.*)\n$/s.exec(utf8(stdout, 'Git object directory'));
  if (!info) throw new GitError('Unsupported Git object format or object directory');

  // Older Git ignores GIT_NO_LAZY_FETCH. Fail closed for partial clones on
  // versions without its command-line equivalent, before peeling any ref.
  const promisor = git(source, ['config', '--name-only', '--get-regexp',
    '^(extensions[.]partialclone|remote[.].*[.](promisor|partialclonefilter))$'], { allowOne: true });
  if (promisor.status === 0) {
    git(source, ['--no-lazy-fetch', 'version'], { label: 'Disabling lazy fetch for this partial clone' });
  }
  return { format: info[1], objects: info[2] };
}

function objectId(repo, value) {
  if (typeof value !== 'string' || !repo.oid.test(value)) {
    throw new GitError('Expected a full Git object SHA');
  }
  return value.toLowerCase();
}

// Git can freshen a borrowed loose object or an entire pack when writing an
// identical object (notably on binary conflicts). Never give merge-tree or
// commit-tree an alternate. Pack only missing inputs into the private store.
function materialize(repo, revisions, single) {
  // An accounted commit includes its complete tree, but not necessarily its
  // parents. Never prune the history walk for multiple merge bases.
  const tips = single ? revisions.filter(id => !repo.inputs.has(id)) : revisions;
  if (!tips.length) return;
  const { stdout } = git(repo.reader, ['rev-list', '--objects', '--no-object-names',
    ...(single ? ['--no-walk'] : []), ...tips]);
  const ids = stdout.toString().trim().split('\n').filter(id => !repo.inputs.has(id));
  if (!ids.length) return;
  if (ids.length + repo.inputs.size > 250_000) throw new GitError('Merge inputs exceed 250,000 objects');
  const input = ids.join('\n') + '\n';
  const sizes = git(repo.reader, ['cat-file', '--batch-check=%(objectsize)', '--buffer'], { input });
  let bytes = repo.bytes;
  for (const size of sizes.stdout.toString().trim().split('\n')) {
    if (!/^\d+$/.test(size)) throw new GitError('Missing Git object in merge input');
    bytes += Number(size);
    if (bytes > 1024 * MiB) throw new GitError('Merge inputs exceed 1 GiB uncompressed');
  }
  // merge-tree and commit-tree write loose objects here. Charge those inputs
  // too, including new subtrees and blobs, but don't copy them into a pack.
  const missing = repo.inputs.size ? ids.filter(id =>
    !existsSync(join(repo.cwd, 'objects', id.slice(0, 2), id.slice(2)))) : ids;
  if (missing.length) {
    git(repo.reader, ['pack-objects', '--threads=1', '--window=0', '--compression=1', 'objects/pack/pack'],
      { input: missing.length === ids.length ? input : missing.join('\n') + '\n' });
  }
  repo.bytes = bytes;
  // Retain slices of the new IDs only, not the full rev-list from each merge.
  for (const id of input.trimEnd().split('\n')) repo.inputs.add(id);
}

function simulate(repo, left, right) {
  const base = git(repo.reader, ['merge-base', '--all', left, right], { allowOne: true });
  if (base.status === 1) throw new GitError('Cannot merge unrelated histories: no common ancestor');
  const ancestor = base.stdout.toString().trim();
  if (ancestor === left || ancestor === right) {
    return { ok: true, commit: ancestor === left ? right : left };
  }
  // A single explicit base needs just three snapshots. Criss-cross histories
  // need the reachable graph so Git can recursively merge the bases itself.
  const single = repo.oid.test(ancestor);
  materialize(repo, single ? [left, right, ancestor] : [left, right], single);
  const options = single ? [`--merge-base=${ancestor}`] : [];

  // With messages disabled Git emits only tree NUL [path NUL ...]. Status 1
  // alone is insufficient: bad merge inputs can also exit 1 without a tree.
  const { stdout, status, stderr } = git(repo,
    ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', ...options, left, right], { allowOne: true });
  const [tree, ...paths] = utf8(stdout, 'merge paths').split('\0');
  if (!repo.oid.test(tree) || paths.pop() !== '' || (status === 0 && paths.length)) {
    throw new GitError(`git merge-tree failed: ${stderr.toString().trim() || 'invalid merge result'}`);
  }
  if (status === 1) return { ok: false, paths };
  const { stdout: commit } = git(repo, ['commit-tree', tree, '-p', left, '-p', right, '-m', 'MergeCue simulation']);
  return { ok: true, commit: objectId(repo, commit.toString().trim()) };
}

// ls-tree -l gives sizes before we inflate blobs. Count bytes per path even
// when paths share a blob, and cap file count to bound metadata for tiny files.
function listFiles(repo, commit, runtime) {
  const { stdout } = git(repo, ['ls-tree', runtime ? '-rzt' : '-rz', '-l', `${commit}^{commit}`]);
  const label = runtime ? 'Runtime' : 'Source';
  const files = new Map();
  const dirs = new Set();
  let total = 0;
  const entries = utf8(stdout, 'Git tree paths').split('\0');
  if (entries.pop() !== '') throw new GitError('Incomplete Git tree listing');
  for (const entry of entries) {
    const regular = /^100(?:644|755) blob /.test(entry);
    const tab = entry.indexOf('\t');
    const path = entry.slice(tab + 1);
    if (runtime) {
      // -t lists every directory before its children, including empty trees.
      const slash = path.lastIndexOf('/');
      const name = path.slice(slash + 1);
      if (tab < 0 || controls.test(name) || /\\|^[a-z]:/i.test(name) || /^(?:\.{0,2}|\.git|node_modules)$/i.test(name) ||
          Buffer.byteLength(name) > 255 || Buffer.byteLength(path) > 4095 || files.has(path) || dirs.has(path) ||
          (slash >= 0 && !dirs.has(path.slice(0, slash)))) throw new GitError(`Unsafe runtime path: ${path}`);
      if (entry.startsWith('040000 tree ')) {
        dirs.add(path);
        continue;
      }
      if (!regular) {
        const kind = entry.startsWith('120000 ') ? 'symlink' : entry.startsWith('160000 ') ? 'submodule' : 'entry';
        throw new GitError(`Unsupported runtime ${kind}: ${path}`);
      }
    } else {
      if (!regular || /(?:^|\/)(?:node_modules|\.git)\//i.test(path)) continue;
      if (!isConfigPath(path) && (!/\.(?:m?[jt]s|[jt]sx)$/i.test(path) || /\.d\.m?ts$/i.test(path))) continue;
      if (/(?:^|\/)\.{0,2}(?:\/|$)/.test(path)) throw new GitError(`Invalid source path: ${path}`);
    }
    const [, , oid, length] = entry.slice(0, tab).split(/ +/);
    const size = Number(length);
    if (!Number.isSafeInteger(size) || size < 0) throw new GitError(`Missing or unreadable Git blob: ${path}`);
    if (size > 2 * MiB) throw new GitError(`${label} file exceeds 2 MiB: ${path}`);
    total += size;
    if (total > 64 * MiB) throw new GitError(`${label} snapshot exceeds 64 MiB`);
    if (files.size >= 50_000) throw new GitError(`${label} snapshot exceeds 50,000 files`);
    files.set(path, { oid: objectId(repo, oid), size, path });
  }
  return files;
}

function readBatch(repo, batch, runtime) {
  const input = batch.map(({ oid }) => `${oid}\n`).join('');
  const { stdout } = git(repo, ['cat-file', '--batch', '--buffer'], { input });
  let offset = 0;
  for (const file of batch) {
    const header = `${file.oid} blob ${file.size}\n`;
    const start = offset + header.length;
    const end = start + file.size;
    if (stdout.toString('utf8', offset, start) !== header || stdout[end] !== 10) {
      throw new GitError(`Cannot read Git blob: ${file.path}`);
    }
    const bytes = stdout.subarray(start, end);
    if (runtime) file.bytes = bytes;
    else file.text = utf8(bytes, file.path);
    offset = end + 1;
  }
}

// Prioritize the current snapshot, then keep older blobs in spare capacity:
// checking different subsets often removes and restores the same files.
function retainBlobs(blobs, previous) {
  const cache = new Map();
  let retained = 0;
  for (const entries of [blobs, previous]) {
    for (const [oid, { size, text }] of entries) {
      if (cache.size === 4096 || retained + size > 16 * MiB) break;
      if (cache.has(oid)) continue;
      // Detach new keys from their potentially large ls-tree output strings.
      const entry = previous.get(oid) ?? { oid: Buffer.from(oid).toString(), size, text };
      cache.set(entry.oid, entry);
      retained += size;
    }
  }
  return cache;
}

function snapshot(repo, commit, runtime = false) {
  const files = listFiles(repo, commit, runtime);
  const blobs = new Map();
  let batch = [];
  let bytes = 0;
  for (const file of files.values()) {
    if (blobs.has(file.oid)) continue;
    blobs.set(file.oid, file);
    if (!runtime) {
      file.text = repo.cache.get(file.oid)?.text;
      if (file.text !== undefined) continue;
    }
    if (bytes + file.size > 8 * MiB || batch.length === 4096) {
      readBatch(repo, batch, runtime);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.size;
  }
  if (batch.length) readBatch(repo, batch, runtime);
  if (!runtime) repo.cache = retainBlobs(blobs, repo.cache);
  // Deduplicate reads, not mutable buffers. Never expose a batch or cache its bytes.
  for (const [path, { oid }] of files) {
    const blob = blobs.get(oid);
    files.set(path, runtime ? Buffer.from(blob.bytes) : blob.text);
  }
  return files;
}

/**
 * Resolve local refs and simulate merges without a checkout. Synthetic commits
 * live only until dispose(); call it in a finally block. No objects are fetched.
 *
 * Each snapshot allows 50,000 files, 2 MiB each and 64 MiB total. sources()
 * selects UTF-8 sources and configs; runtimeFiles() requires a safe regular
 * tree and returns its exact bytes, including non-source files.
 * Divergent merges share a private input budget of 250,000 objects / 1 GiB
 * uncompressed per repository handle, including non-source files. Each Git
 * command is limited to 60 seconds and 16 MiB of captured output.
 */
export function openRepository(cwd) {
  const source = { cwd: absolute(cwd), env: environment() };
  const { format, objects } = discover(source);
  const oid = format === 'sha1' ? /^[a-f0-9]{40}$/i : /^[a-f0-9]{64}$/i;
  const dir = mkdtempSync(join(tmpdir(), 'mergecue-'));
  // Git's C-quoted alternate syntax keeps ':' inside a single directory name.
  const alternate = `"${objects.replace(/["\\]/g, '\\$&')}"`;
  // Pin private commands to the bare store even if TMPDIR is inside a checkout.
  const env = { ...source.env, GIT_DIR: '.' };
  const reader = { cwd: dir, oid, cache: new Map(), env: { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate } };
  const repo = { cwd: dir, oid, env, reader, inputs: new Set(), bytes: 0 };
  let disposed = false;
  function ensureOpen() {
    if (disposed) throw new GitError('Git repository has been disposed');
  }
  function dispose() {
    if (disposed) return;
    rmSync(dir, { recursive: true, force: true });
    reader.cache.clear();
    repo.inputs.clear();
    disposed = true;
  }
  try {
    git(repo, ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, '-b', 'main']);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    resolve(ref) {
      ensureOpen();
      if (typeof ref !== 'string' || !ref || ref.startsWith('-') || ref.includes(':') ||
          controls.test(ref) || ref.trim() !== ref || !ref.isWellFormed()) {
        throw new GitError('Invalid Git ref');
      }
      const { stdout } = git(source, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
        label: `git rev-parse for ref ${JSON.stringify(ref.slice(0, 200))}`,
      });
      return objectId(repo, stdout.toString().trim());
    },
    merge(left, right) {
      ensureOpen();
      return simulate(repo, objectId(repo, left), objectId(repo, right));
    },
    sources(commit) {
      ensureOpen();
      return snapshot(reader, objectId(repo, commit));
    },
    runtimeFiles(commit) {
      ensureOpen();
      return snapshot(reader, objectId(repo, commit), true);
    },
    dispose,
  };
}
