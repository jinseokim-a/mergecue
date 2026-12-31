import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const limit = 128 * 1024;
const patchLimit = 512 * 1024;
const excluded = /^(?:\.git|\.github|node_modules|(?:__)?(?:tests?|fixtures?)(?:__)?)$/i;

export function validateRepairPath(file) {
  if (typeof file !== 'string' || file.length > 240 || !/[^/]\.(?:m?[jt]s|[jt]sx)$/.test(file) ||
      /\.d\.m?ts$/i.test(file) || /(?:^|[/.])(?:test|spec)\./i.test(file) ||
      file.split('/').some(part => !/^[A-Za-z0-9_@.\[\]-]+$/.test(part) || part.startsWith('-') ||
        part.endsWith('.') || excluded.test(part))) {
    throw new TypeError('Unsafe repair path: expected a relative JS/TS source file');
  }
  return file;
}

function validateText(text, kind, max) {
  if (typeof text !== 'string') throw new TypeError(`Repair requires non-binary UTF-8 ${kind}`);
  if (text.length > max || Buffer.byteLength(text) > max) {
    throw new RangeError(`Repair ${kind} exceeds ${max / 1024} KiB`);
  }
  if (!text.isWellFormed() || /[\x00-\x08\x0e-\x1f\x7f]/.test(text)) {
    throw new TypeError(`Repair requires non-binary UTF-8 ${kind}`);
  }
}

function validateEdit({ before, after }) {
  validateText(before, 'source', limit);
  validateText(after, 'source', limit);
  if (before === after) throw new Error('Cannot repair unchanged source');
}

// No inherited Git overrides, executable helpers, global config or user identity.
const env = {
  PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', LC_ALL: 'C', HOME: '/dev/null',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'MergeCue Bot', GIT_COMMITTER_NAME: 'MergeCue Bot',
  GIT_AUTHOR_EMAIL: 'mergecue@example.invalid', GIT_COMMITTER_EMAIL: 'mergecue@example.invalid',
};

function git(repo, args, { input, optional = false } = {}) {
  const flags = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
  const { error, status, stdout } = spawnSync('git', [...flags, ...args], {
    cwd: repo.cwd, env: repo.env, input, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
  });
  if (optional && status === 1 && !error) return null;
  if (error || status !== 0) throw new Error(`Repair: git ${args[0]} failed (${error?.code ?? status})`);
  return stdout;
}

function objectId(format, type, bytes) {
  return createHash(format).update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
}

function baseEntry(repo, { format, sha, file }) {
  // cat-file can peel a tag and Git normally trusts the names of loose objects.
  const commit = git(repo, ['cat-file', 'commit', sha]);
  if (objectId(format, 'commit', commit) !== sha) throw new Error('Invalid repair base commit SHA');
  const entry = git(repo, ['ls-tree', '--full-tree', '-l', '-z', sha, '--', file]).toString();
  const match = /^(100644|100755) blob ([a-f0-9]+) +(\d+)\t([^\0]+)\0$/.exec(entry);
  if (!match || match[4] !== file) throw new Error('Repair target must be a tracked regular file');
  const [, mode, oid, size] = match;
  if (Number(size) > limit) throw new RangeError('Repair base blob exceeds 128 KiB');
  const blob = git(repo, ['cat-file', 'blob', oid]);
  if (!isUtf8(blob) || blob.includes(0)) throw new Error('Repair base is not UTF-8 text');
  if (objectId(format, 'blob', blob) !== oid) throw new Error('Corrupt repair base blob');
  return { mode, oid, commit, text: blob.toString() };
}

function requireNewBranch(source, ref) {
  // An all-zero old OID alone does not protect a dangling symbolic ref.
  const symbolic = name => git(source, ['symbolic-ref', '--quiet', '--no-recurse', name], { optional: true });
  if (symbolic(ref) || symbolic('HEAD')?.toString().trim() === ref ||
      git(source, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref], { optional: true })) {
    throw new Error('Repair branch already exists');
  }
}

function looseBranch(source, ref) {
  // Git can follow a relative filesystem symlink without calling it a symref.
  const info = git(source, ['rev-parse', '--show-ref-format', '--path-format=absolute', '--git-common-dir']);
  // Older Git echoes unknown options and only has the files backend.
  const paths = /^(files|--show-ref-format|reftable)\n(\/.*)\n$/s.exec(info.toString());
  if (!paths || !isUtf8(info)) throw new Error('Invalid repair repository path');
  if (paths[1] === 'reftable') return null;
  for (const name of ['refs', 'refs/heads', 'refs/heads/mergecue', 'packed-refs', ref]) {
    const path = join(paths[2], name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    const file = name === ref || name === 'packed-refs';
    if (file ? !stat.isFile() : !stat.isDirectory()) throw new Error('Unsafe repair branch path');
    if (name === ref) return { path, size: stat.size };
  }
  return null;
}

function directCommit(source, ref, format) {
  const loose = looseBranch(source, ref);
  if (git(source, ['symbolic-ref', '--quiet', '--no-recurse', ref], { optional: true })) {
    throw new Error('Symbolic repair branch');
  }
  const line = git(source, ['for-each-ref', '--format=%(objectname)%00%(refname)%00%(symref)', ref]).toString();
  if (!line && !loose && git(source, ['show-ref', '--verify', '--quiet', ref], { optional: true }) === null) return null;
  const commit = line.split('\0', 1)[0];
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || line !== `${commit}\0${ref}\0\n`) {
    throw new Error('Ambiguous repair branch');
  }
  // Git accepts trailing garbage after an OID. Check loose bytes without filters or writes.
  if (loose) {
    const bytes = Buffer.from(loose.size === commit.length ? commit : commit + '\n');
    if (loose.size !== bytes.length ||
        git(source, ['hash-object', '--no-filters', '--', loose.path]).toString().trim() !== objectId(format, 'blob', bytes)) {
      throw new Error('Malformed repair branch');
    }
  }
  return commit;
}

function recoverEdit(scratch, { mode, oid, text: before }, { file, patch }) {
  // Only the deployed blob is available to apply. In particular, no alternate
  // object directory may be present when Git writes the resulting blob.
  git(scratch, ['hash-object', '--no-filters', '-w', '--stdin'], { input: before });
  git(scratch, ['update-index', '--add', '--cacheinfo', `${mode},${oid},${file}`]);
  git(scratch, ['apply', '--cached', '--whitespace=nowarn', '-'], { input: patch });
  const blob = git(scratch, ['cat-file', 'blob', `:${file}`]);
  if (!isUtf8(blob)) throw new Error('Invalid UTF-8 repair patch result');
  const edit = { before, after: blob.toString() };
  validateEdit(edit);
  return edit;
}

// Both write-tree and unpack-objects can refresh existing objects (even in
// alternates). Build privately, then send only missing objects, not history.
function installObjects(scratch, store) {
  const ids = git(scratch, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']);
  const known = git(store, ['cat-file', '--batch-check=%(objectname)'], { input: ids }).toString();
  const missing = known.split('\n').filter(line => line.endsWith(' missing')).map(line => line.split(' ')[0]);
  if (!missing.length) return;
  const pack = git(scratch, ['pack-objects', '--stdout', '--window=0'], { input: missing.join('\n') + '\n' });
  git(store, ['unpack-objects', '-q'], { input: pack });
}

function repair({ cwd, sha, file, before, after, id, patch }, operation) {
  validateRepairPath(file);
  if (typeof cwd !== 'string' || !cwd) throw new TypeError('Missing repair repository');
  if (typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    throw new TypeError('Expected a full lowercase commit SHA');
  }
  if (typeof id !== 'string' || id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    throw new TypeError('Invalid repair ID');
  }
  const publish = operation === 'publish';
  const recover = operation === 'stage' || operation === 'find';
  if (recover) {
    validateText(patch, 'patch', patchLimit);
    const [header, index, from, to, hunk] = patch.split('\n', 5);
    if (header !== `diff --git a/${file} b/${file}` || !index?.startsWith('index ') ||
        from !== `--- a/${file}` || to !== `+++ b/${file}` || !hunk?.startsWith('@@ ') ||
        /\n(?:diff |GIT binary patch)/.test(patch)) {
      throw new Error('Expected a single-file repair patch');
    }
  } else {
    validateEdit({ before, after });
  }

  const source = { cwd: resolve(cwd), env };
  const info = git(source, ['rev-parse', '--is-inside-work-tree', '--show-object-format',
    '--path-format=absolute', '--git-path', 'objects']);
  const repo = /^true\n(sha1|sha256)\n(\/.*)\n$/s.exec(info.toString());
  if (!repo || !isUtf8(info)) throw new Error('Repair requires a non-bare Git worktree');
  const [, format, objects] = repo;
  if (sha.length !== (format === 'sha1' ? 40 : 64)) throw new Error('Wrong SHA length for this repository');

  const dir = mkdtempSync(join(tmpdir(), 'mergecue-repair-'));
  try {
    // The index, refs, attributes and config for all object plumbing are private.
    const scratch = { cwd: dir, env: { ...env, GIT_DIR: '.', GIT_INDEX_FILE: join(dir, 'index') } };
    git(scratch, ['init', '--bare', '--quiet', '--template=', '-b', 'main', `--object-format=${format}`]);
    const store = { cwd: dir, env: { ...scratch.env, GIT_OBJECT_DIRECTORY: objects } };
    const base = baseEntry(store, { format, sha, file });
    const { mode, oid, commit: parent } = base;
    const branch = `mergecue/${id}`;
    const ref = `refs/heads/${branch}`;
    let commit;
    if (operation === 'find') {
      commit = directCommit(source, ref, format);
      if (commit === null) return null;
    }
    const edit = recover ? recoverEdit(scratch, base, { file, patch }) : { before, after };
    if (edit.before !== base.text) throw new Error('Repair before text does not match the exact base blob');
    if (publish) requireNewBranch(source, ref);

    const next = git(scratch, ['hash-object', '--no-filters', '-w', '--stdin'], { input: edit.after }).toString().trim();
    // Quote the alternate so a colon in a repository name cannot add a second store.
    const alternate = `"${objects.replace(/["\\]/g, '\\$&')}"`;
    const reader = { cwd: dir, env: { ...scratch.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate } };
    git(reader, ['read-tree', sha]);
    const stage = blob => git(scratch, ['update-index', '--cacheinfo', `${mode},${blob},${file}`]);
    // Unchanged blobs live only in the source. Restaging the original entry
    // invalidates cached trees along its path so Git recomputes their IDs.
    const writeTree = () => git(scratch, ['write-tree', '--missing-ok']).toString().trim();
    stage(oid);
    if (!parent.toString().startsWith(`tree ${writeTree()}\n`)) throw new Error('Corrupt repair base tree');
    stage(next);
    if (!publish) {
      // Render from a fresh base index, not the index modified by apply.
      const rendered = git(reader, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames',
        '--text', '--full-index', sha, '--', file]);
      if (operation === 'render') return rendered.toString();
      if (!rendered.equals(Buffer.from(patch))) throw new Error('Noncanonical repair patch');
      if (operation === 'stage') return edit;
    }

    const tree = writeTree();
    if (publish) {
      git(scratch, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: parent });
      commit = git(scratch, ['commit-tree', tree, '-p', sha, '-m', `MergeCue repair ${id}`]).toString().trim();
      installObjects(scratch, store);
    }
    const raw = git(store, ['diff-tree', '--no-commit-id', '--raw', '--no-renames', '--no-abbrev',
      '-r', '-z', sha, commit, '--']).toString();
    const result = git(store, ['cat-file', 'commit', commit]);
    if (raw !== `:${mode} ${mode} ${oid} ${next} M\0${file}\0` || objectId(format, 'commit', result) !== commit ||
        !result.toString().startsWith(`tree ${tree}\nparent ${sha}\nauthor `) ||
        !git(store, ['cat-file', 'blob', next]).equals(Buffer.from(edit.after))) {
      throw new Error('Invalid one-file repair commit');
    }
    if (!publish) {
      const bot = String.raw`MergeCue Bot <mergecue@example\.invalid> [1-9]\d{0,10} [+-](?:0\d|1[0-4])[0-5]\d`;
      const metadata = new RegExp(`^tree ${tree}\nparent ${sha}\nauthor ${bot}\ncommitter ${bot}\n\nMergeCue repair ${id}\n$`);
      if (!metadata.test(result.toString()) || directCommit(source, ref, format) !== commit) {
        throw new Error('Invalid repair branch or commit metadata');
      }
      return { branch, commit };
    }
    git(source, ['update-ref', '--no-deref', ref, commit, '0'.repeat(sha.length)]);
    if (git(source, ['show-ref', '--verify', '--hash', ref]).toString().trim() !== commit) {
      throw new Error('Repair branch verification failed');
    }
    return { branch, commit };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function makePatch(input) {
  return repair(input, 'render');
}

export function createRepairBranch(input) {
  return repair(input, 'publish');
}

export function findRepairBranch(input) {
  return repair(input, 'find');
}

export function stagedRepairSource(input) {
  return repair(input, 'stage');
}
