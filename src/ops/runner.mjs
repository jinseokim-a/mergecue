import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const MiB = 1024 * 1024;
const image = 'node:24-bookworm-slim';
const reservedDir = /^(?:node_modules|config|package\.json|[tj]sconfig(?:\..+)?\.json)$/i;

class RunnerError extends Error {
  name = 'RunnerError';
}

function safeTestPath(file) {
  if (typeof file !== 'string' || file.length > 1024 || file.includes('..')) return false;
  const parts = file.split('/');
  return parts.length <= 64 && parts.every((part, i) => /^[a-z0-9_][a-z0-9_.-]{0,254}$/i.test(part) &&
    !part.endsWith('.') && (i === parts.length - 1 || !reservedDir.test(part)));
}

export function validateTestPath(file) {
  if (!safeTestPath(file) || !/\.(?:test|spec)\.m?[jt]s$/.test(file)) {
    throw new RunnerError('Invalid test path. Select a repository-relative .test or .spec JS/TS file.');
  }
  return file;
}

// Only the selected test becomes an argument. Other paths may include project
// dotfiles, scoped packages, route segments and configuration directories.
const reserved = /^(?:\.git|node_modules)$|^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const sensitiveDotfile = /^\.(?:env(?:rc)?|npmrc|yarnrc|netrc|pypirc|git-credentials|gitconfig|ssh|aws|kube|docker|gnupg)(?:[._-]|$)/i;
const credential = /^(?:_netrc|\.?(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt))?)$/i;
const keyFile = /^id_(?:rsa|dsa|ecdsa|ed25519)$|\.(?:env|pem|key|p12|pfx)$/i;

function snapshotPath(file) {
  const parts = typeof file === 'string' && file.length <= 1024 ? file.split('/') : [];
  if (!parts.length || parts.length > 64 || Buffer.byteLength(file) > 1024 || file !== file.normalize('NFC') ||
      parts.some(part => !/^[\p{L}\p{N}\p{M}_.@+\[\]() -]+$/u.test(part) || Buffer.byteLength(part) > 255 ||
        /^ |[. ]$/.test(part) || reserved.test(part))) {
    throw new RunnerError('Unsafe or unportable snapshot path.');
  }
  if (parts.some(part => sensitiveDotfile.test(part) || credential.test(part) || keyFile.test(part))) {
    throw new RunnerError('Refusing a possible credential file in the snapshot.');
  }
  return parts;
}

// Freeze paths and bytes before the first await. Reject collisions even on
// case-sensitive hosts so staging can never merge two distinct Git paths.
function snapshot(files, testFile) {
  if (!(files instanceof Map) || !files.has(testFile)) throw new RunnerError('Invalid snapshot or missing test file.');
  if (files.size > 50_000) throw new RunnerError('Snapshot exceeds 50,000 files.');
  const entries = new Map();
  let directories = 0;
  let total = 0;
  function add(path, bytes = null) {
    const key = path.toUpperCase();
    const prior = entries.get(key);
    if (prior) {
      if (bytes === null && prior.bytes === null && prior.path === path) return;
      throw new RunnerError('Conflicting snapshot paths.');
    }
    if (bytes === null && ++directories > 50_000) throw new RunnerError('Too many snapshot directories.');
    entries.set(key, { path, bytes });
  }
  for (const [file, value] of files) {
    const parts = snapshotPath(file);
    if (!Buffer.isBuffer(value) &&
        (typeof value !== 'string' || !value.isWellFormed() || /[\x00-\x08\x0e-\x1f\x7f]/.test(value))) {
      throw new RunnerError('Expected a Buffer or plain UTF-8 text in the snapshot.');
    }
    const size = Buffer.byteLength(value);
    total += size;
    if (size > 2 * MiB || total > 64 * MiB) {
      throw new RunnerError('Snapshot exceeds size limits (2 MiB per file, 64 MiB total).');
    }
    let path = 'work';
    for (const part of parts) {
      add(path);
      path += '/' + part;
    }
    add(path, Buffer.from(value));
  }
  return entries.values();
}

async function stage(root, entries, signal) {
  // The private parent stays 0700. Only the bind-mounted subtree must be
  // readable by the container UID, even with a restrictive host umask.
  for (const { path, bytes } of entries) {
    signal.throwIfAborted();
    const target = join(root, path);
    if (bytes === null) {
      await mkdir(target);
      await chmod(target, 0o755);
    } else {
      await writeFile(target, bytes, { flag: 'wx' });
      await chmod(target, 0o444);
    }
  }
}

// Fixed Node 24 reporter. Test stdout/stderr and diagnostics never become
// protocol records. Suites can be skipped without incrementing counts.skipped.
async function* reporter(events) {
  for await (const { type, data } of events) {
    if (data.skip !== undefined || data.todo !== undefined) yield 'incomplete\n';
    if (type !== 'test:summary') continue;
    const { tests, passed, failed, cancelled, skipped, todo } = data.counts;
    yield [data.file ? 'file' : 'run', tests, passed, failed, cancelled, skipped, todo, data.success].join(' ') + '\n';
  }
}

function result({ code, output }) {
  if (code !== 0 && code !== 1) throw new RunnerError(`Docker failed. Check the daemon and local ${image} image.`);
  // Node counts a file that failed to load (or registered no tests) as one
  // synthetic test. Only a completed test harness also emits a file summary.
  const match = /^file ([1-9]\d*) (\d+) (\d+) 0 0 0 (true|false)\nrun \1 \2 \3 0 0 0 \4\n$/.exec(output);
  if (match) {
    const tests = Number(match[1]);
    const failures = Number(match[3]);
    const passed = failures === 0;
    if (Number.isSafeInteger(tests) && tests === Number(match[2]) + failures &&
        passed === (code === 0) && passed === (match[4] === 'true')) return { passed, tests, failures };
  }
  throw new RunnerError('Invalid or incomplete Node test summary. Check startup, skipped/todo tests and test count.');
}

async function docker(cwd, args, signal) {
  signal.throwIfAborted();
  const child = childProcess.spawn('docker', args, {
    cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: cwd, DOCKER_CONFIG: cwd },
  });
  let bytes = 0;
  let output = '';
  let error;
  function stop(message) {
    if (error) return;
    error = new RunnerError(message);
    child.kill('SIGKILL');
  }
  const abort = () => stop('Docker interrupted.');
  signal.addEventListener('abort', abort, { once: true });
  child.once('error', () => { error ??= new RunnerError('Cannot start Docker. Ensure Docker is installed.'); });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('error', () => stop('Docker output stream failed.'));
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) stop('Docker output limit exceeded.');
      else if (stream === child.stdout) output += chunk.toString();
    });
  }
  const code = await new Promise(resolve => child.once('close', resolve));
  signal.removeEventListener('abort', abort);
  if (error && !child.pid) throw error;
  return { code, output, error };
}

async function execute(root, testFile, signal) {
  const name = `mergecue-test-${randomUUID()}`;
  const run = await docker(root, [
    'run', '--rm', '--name', name, '--pull=never', '--network=none', '--read-only', '--user=65534:65534',
    '--cap-drop=ALL', '--security-opt=no-new-privileges=true', '--pids-limit=64', '--cpus=1',
    '--memory=256m', '--memory-swap=256m', '--ulimit=nofile=256:256', '--ulimit=core=0', '--log-driver=none',
    '--workdir=/work', `--mount=type=bind,src=${root}/work,dst=/work,readonly`, '--entrypoint=/usr/local/bin/node',
    image, '--test', `--test-reporter=data:text/javascript,${encodeURIComponent(`export default ${reporter}`)}`,
    '--', testFile,
  ], signal);
  // Killing an attached CLI doesn't necessarily stop its container. Wait for
  // CLI close first; removal must not inherit the caller's cancellation.
  if (run.error || run.code === null) {
    const cleanup = await docker(root, ['rm', '--force', name], AbortSignal.timeout(5000));
    if (cleanup.error || cleanup.code !== 0) throw new RunnerError('Docker cleanup could not be confirmed.');
    throw run.error ?? new RunnerError('Docker terminated unexpectedly.');
  }
  return result(run);
}

export async function runTest(files, testFile, { signal, timeoutMs = 30_000 } = {}) {
  validateTestPath(testFile);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RunnerError('Invalid test timeout.');
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    stop.throwIfAborted();
    const entries = snapshot(files, testFile);
    // Fixed base: neither TMPDIR nor Docker's comma-separated mount syntax
    // can redirect the bind mount into a checkout or credentials directory.
    const root = await mkdtemp('/tmp/mergecue-test-');
    let summary;
    try {
      await stage(root, entries, stop);
      summary = await execute(root, testFile, stop);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    stop.throwIfAborted();
    return summary;
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Test run aborted.', 'AbortError');
    if (timeout.aborted) throw new RunnerError('Docker test run timed out.');
    if (error instanceof RunnerError) throw error;
    throw new RunnerError('Could not prepare or run the Docker test.');
  }
}
