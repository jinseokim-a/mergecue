import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, types } from 'node:util';

const maxBytes = 8 * 1024 * 1024;
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;

function syncDirectory(path) {
  const fd = openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function checkDirectory(path, shared = false) {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new TypeError(`Expected a directory, not a symlink or file: ${path}`);
  if (!shared && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)) {
    throw new TypeError(`Expected a private directory owned by the current user: ${path}`);
  }
}

function createDirectory(path, shared = false) {
  const first = mkdirSync(path, { recursive: true, mode: 0o700 });
  checkDirectory(path, shared);
  if (first) {
    // Only an existing ancestor of the supplied root may be an alias (e.g. macOS /tmp).
    for (let dir = path; dir !== first; dir = dirname(dir)) syncDirectory(dirname(dir));
    syncDirectory(shared ? realpathSync(dirname(first)) : dirname(first));
  }
}

function checkSize(bytes) {
  if (bytes > maxBytes) throw new RangeError('State exceeds 8 MiB.');
}

function load(file) {
  let fd;
  try {
    fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error.code === 'ELOOP') throw new TypeError('Refusing a symlink state file.', { cause: error });
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    // A reader that opened just before a rename may already have an unlinked inode.
    if (!stat.isFile() || stat.nlink > 1) throw new TypeError('Expected a regular, unshared state file.');
    checkSize(stat.size);
    const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return { value: JSON.parse(utf8.decode(readFileSync(fd))), stat };
  } finally {
    closeSync(fd);
  }
}

function save(file, json, before) {
  const temp = `${file}.tmp`;
  // Only the lock holder touches this name. A killed writer can leave a partial file here.
  rmSync(temp, { force: true });
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, json);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Detect out-of-band replacement or edits during the transform, including a symlink swap.
    const now = lstatSync(file, { throwIfNoEntry: false });
    if (now?.ino !== before?.ino || now?.dev !== before?.dev || now?.ctimeMs !== before?.ctimeMs ||
        now?.size !== before?.size) throw new Error('State file changed during update.');
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  syncDirectory(dirname(file));
}

function liveOwner(lock) {
  try {
    checkDirectory(lock);
    const owners = readdirSync(lock);
    if (!owners.length) return false;
    const [owner] = owners;
    const match = /^([1-9]\d{0,9})-[0-9a-f-]{36}$/.exec(owner);
    if (owners.length !== 1 || !match) throw new TypeError('Invalid state lock.');
    try {
      process.kill(Number(match[1]), 0);
      return true;
    } catch (error) {
      if (error.code === 'EPERM') return true;
      if (error.code !== 'ESRCH') throw error;
    }
    // Never remove the lock itself: another reaper may already have let a new writer in.
    rmdirSync(join(lock, owner));
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function locked(dir, work) {
  const lock = join(dir, 'lock');
  const owner = `${process.pid}-${randomUUID()}`;
  const staging = join(dir, `.${owner}`);
  mkdirSync(join(staging, owner), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + 5_000;
  try {
    // POSIX rename can replace an empty directory, never a nonempty one. Publish the
    // owner and acquire in one step, with no ownerless interval or time-based eviction.
    for (;;) {
      try {
        renameSync(staging, lock);
        break;
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      }
      if (performance.now() >= deadline) throw new Error('Timed out waiting for the state lock.');
      if (liveOwner(lock)) await delay(10 + Math.random() * 20);
    }
    try {
      return work();
    } finally {
      renameSync(lock, staging);
    }
  } finally {
    rmdirSync(join(staging, owner));
    rmdirSync(staging);
  }
}

export function openStore(directory, { service, environment }, { initial, validate }) {
  for (const [name, value] of Object.entries({ directory, service, environment })) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
      throw new TypeError(`Invalid ${name}.`);
    }
  }
  if (typeof initial !== 'function' || typeof validate !== 'function') {
    throw new TypeError('Expected initial and validate functions.');
  }
  const root = resolve(directory);
  const key = createHash('sha256').update(JSON.stringify([service, environment])).digest('hex');
  const dir = join(root, key);
  const artifacts = join(dir, 'repairs');
  const file = join(dir, 'state.json');
  createDirectory(root, true);
  createDirectory(dir);
  createDirectory(artifacts);

  function checkLayout() {
    checkDirectory(root, true);
    checkDirectory(dir);
    checkDirectory(artifacts);
  }

  function scoped(state) {
    if (typeof state?.then === 'function') {
      // A rejected Promise from a misbehaving callback must not also escape as unhandled.
      if (types.isPromise(state)) state.catch(() => undefined);
      throw new TypeError('State callbacks must be synchronous.');
    }
    if (state?.service !== service || state.environment !== environment || Array.isArray(state)) {
      throw new TypeError('State does not match the service and environment scope.');
    }
    return state;
  }

  function checked(value) {
    return scoped(validate(scoped(value)));
  }

  function prepare(value) {
    const state = checked(value);
    const json = JSON.stringify(state);
    checkSize(Buffer.byteLength(json));
    const snapshot = scoped(JSON.parse(json));
    if (!isDeepStrictEqual(state, snapshot)) throw new TypeError('Expected plain JSON state.');
    return { json, snapshot };
  }

  function current() {
    checkLayout();
    const { value, stat } = load(file);
    return { state: stat ? checked(value) : prepare(initial()).snapshot, stat };
  }

  async function update(transform) {
    if (typeof transform !== 'function' || types.isAsyncFunction(transform)) {
      throw new TypeError('Expected a synchronous state transform.');
    }
    checkLayout();
    return locked(dir, () => {
      const { state, stat } = current();
      const { json, snapshot } = prepare(transform(state));
      checkLayout();
      save(file, json, stat);
      return snapshot;
    });
  }

  return { read: () => current().state, update, artifacts };
}
