import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { openStore } from '../src/ops/store.mjs';

const scope = { service: 'api', environment: 'prod' };
const initial = () => ({ ...scope, count: 0 });
const model = {
  initial,
  validate(state) {
    if (!Number.isSafeInteger(state.count) || state.count < 0) throw new TypeError('Invalid count');
    return state;
  },
};
const increment = state => ({ ...state, count: state.count + 1 });
const stateFile = store => join(dirname(store.artifacts), 'state.json');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mergecue-store-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test('uses an explicit directory, scope and synchronous model', t => {
  const root = fixture(t);
  for (const path of [undefined, '', '  ', 0, 'bad\0path']) {
    assert.throws(() => openStore(path, scope, model), /directory/);
  }
  for (const invalid of [{ service: null }, { environment: '' }, { service: ['api'] }]) {
    assert.throws(() => openStore(root, { ...scope, ...invalid }, model), /service|environment/);
  }
  assert.throws(() => openStore(root, scope, { initial }), /validate/);
  const wrong = openStore(root, scope, { ...model, initial: () => ({ ...initial(), environment: 'dev' }) });
  assert.throws(() => wrong.read(), /scope/);
});

test('missing state is fresh, validated and not written until an update', async t => {
  const root = fixture(t);
  const seed = initial();
  const store = openStore(root, scope, { ...model, initial: () => seed });
  store.read().count = 92;
  assert.deepEqual(store.read(), initial());
  assert.equal(existsSync(stateFile(store)), false);
  seed.count = -1;
  await assert.rejects(store.update(increment), /Invalid count/);
  assert.equal(existsSync(stateFile(store)), false);
});

test('keeps each tuple private and distinct without changing the caller’s directory mode', async t => {
  const root = join(fixture(t), 'shared');
  mkdirSync(root);
  chmodSync(root, 0o755);
  const scopes = [scope, { service: 'api/prod', environment: 'eu' }, { service: 'api', environment: 'prod/eu' }];
  const stores = scopes.map(s => openStore(relative(process.cwd(), root), s, {
    ...model, initial: () => ({ ...s, count: 0 }),
  }));
  assert.equal(new Set(stores.map(s => s.artifacts)).size, scopes.length);
  for (const [index, store] of stores.entries()) {
    assert.ok(isAbsolute(store.artifacts));
    assert.equal(dirname(dirname(store.artifacts)), root);
    for (const dir of [store.artifacts, dirname(store.artifacts)]) {
      assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    }
    await store.update(s => ({ ...s, count: index + 1 }));
    assert.equal(lstatSync(stateFile(store)).mode & 0o777, 0o600);
  }
  assert.deepEqual(stores.map(s => s.read().count), [1, 2, 3]);
  assert.equal(lstatSync(root).mode & 0o777, 0o755);
});

test('creates private roots below an existing parent alias such as macOS /tmp', async t => {
  const parent = fixture(t);
  const alias = join(parent, 'alias');
  symlinkSync(parent, alias);
  const store = openStore(join(alias, 'new', 'state'), scope, model);
  await store.update(increment);
  assert.equal(lstatSync(join(parent, 'new', 'state')).mode & 0o777, 0o700);
  assert.equal(openStore(join(parent, 'new', 'state'), scope, model).read().count, 1);
});

test('replaces the file atomically while open readers keep the complete previous snapshot', async t => {
  const root = fixture(t);
  const store = openStore(root, scope, model);
  const before = await store.update(increment);
  const fd = openSync(stateFile(store), 'r');
  t.after(() => closeSync(fd));
  const next = await openStore(root, scope, model).update(increment);
  assert.deepEqual(JSON.parse(readFileSync(fd, 'utf8')), before);
  assert.deepEqual(next, { ...scope, count: 2 });
  next.count = 10;
  assert.equal(store.read().count, 2);
});

test('rejected transforms never commit mutations or strand the writer lock', async t => {
  const store = openStore(fixture(t), scope, model);
  const before = await store.update(increment);
  for (const [transform, error] of [
    [s => { s.count = 8; throw new Error('aborted'); }, /aborted/],
    [s => ({ ...s, count: -1 }), /Invalid count/],
    [s => ({ ...s, service: 'worker' }), /scope/],
    [s => ({ ...s, environment: 'staging' }), /scope/],
    [async s => s, /synchronous/],
    [s => Promise.resolve(s), /synchronous/],
    [s => ({ ...s, other: NaN }), /JSON/],
  ]) {
    await assert.rejects(store.update(transform), error);
    assert.deepEqual(store.read(), before);
  }
  assert.equal((await store.update(increment)).count, 2);
});

test('corrupt, foreign and model-invalid state is never reset, repaired or passed to a transform', async t => {
  const store = openStore(fixture(t), scope, model);
  const file = stateFile(store);
  for (const bytes of [
    Buffer.from('{'), Buffer.from(JSON.stringify({ ...initial(), count: -1 })),
    Buffer.from(JSON.stringify({ ...initial(), environment: 'dev' })),
    Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from(`",${JSON.stringify(initial()).slice(1)}`)]),
  ]) {
    writeFileSync(file, bytes, { mode: 0o600 });
    assert.throws(store.read);
    let ran = false;
    await assert.rejects(store.update(() => { ran = true; return initial(); }));
    assert.equal(ran, false);
    assert.deepEqual(readFileSync(file), bytes);
  }
});

test('preserves unexpected edits during a transform and releases the lock on commit failure', async t => {
  const store = openStore(fixture(t), scope, model);
  await store.update(increment);
  const file = stateFile(store);
  await assert.rejects(store.update(s => {
    writeFileSync(file, '{');
    return increment(s);
  }), /changed/);
  assert.equal(readFileSync(file, 'utf8'), '{');
  writeFileSync(file, JSON.stringify(initial()));
  assert.equal((await store.update(increment)).count, 1);
});

test('rejects public scope-owned directories without changing their permissions', async t => {
  const root = fixture(t);
  const store = openStore(root, scope, model);
  chmodSync(store.artifacts, 0o755);
  assert.throws(() => openStore(root, scope, model), /private/);
  await assert.rejects(store.update(increment), /private/);
  assert.equal(lstatSync(store.artifacts).mode & 0o777, 0o755);
});

test('enforces 8 MiB in bytes on both sides, inclusive of the exact boundary', async t => {
  const store = openStore(fixture(t), scope, model);
  const base = { ...initial(), text: 'é' };
  const text = 'é' + 'x'.repeat(8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(base)));
  await store.update(s => ({ ...s, text }));
  await assert.rejects(store.update(s => ({ ...s, text: s.text + '!' })), /8 MiB/);
  assert.equal(store.read().text.length, text.length);
  appendFileSync(stateFile(store), ' ');
  assert.throws(store.read, /8 MiB/);
  await assert.rejects(store.update(increment), /8 MiB/);
});

for (const target of ['root', 'scope', 'repairs', 'state']) {
  test(`refuses a substituted ${target} symlink even after open`, async t => {
    const root = join(fixture(t), 'store');
    const store = openStore(root, scope, model);
    await store.update(increment);
    const path = { root, scope: dirname(store.artifacts), repairs: store.artifacts, state: stateFile(store) }[target];
    renameSync(path, `${path}.real`);
    symlinkSync(`${path}.real`, path);
    assert.throws(store.read, /symlink/);
    await assert.rejects(store.update(increment), /symlink/);
    assert.throws(() => openStore(root, scope, model).read(), /symlink/);
    assert.ok(lstatSync(path).isSymbolicLink());
  });
}

const run = promisify(execFile);
function writer(root, body) {
  const module = new URL('../src/ops/store.mjs', import.meta.url);
  const program = `
    import { readSync, writeSync } from 'node:fs';
    import { openStore } from ${JSON.stringify(module.href)};
    const scope = ${JSON.stringify(scope)};
    const store = openStore(process.argv[1], scope, { initial: () => ({ ...scope, count: 0 }), validate: s => s });
    ${body}
  `;
  return run(process.execPath, ['--input-type=module', '-e', program, root], { timeout: 15_000 });
}

test('a live writer is not evicted for age and waiting updates read its commit', async t => {
  const root = fixture(t);
  const store = openStore(root, scope, model);
  await store.update(increment);
  const pending = writer(root, `
    await store.update(s => {
      s.count++;
      writeSync(1, 'locked');
      readSync(0, Buffer.alloc(1));
      return s;
    });
  `);
  const { child } = pending;
  t.after(() => child.kill());
  await Promise.race([once(child.stdout, 'data'), pending]);
  const lock = join(dirname(store.artifacts), 'lock');
  utimesSync(lock, 1, 1);
  const waiting = store.update(increment);
  assert.equal(store.read().count, 1);
  child.stdin.end('x');
  const [, result] = await Promise.all([pending, waiting]);
  assert.equal(result.count, 3);
  assert.equal(store.read().count, 3);
});

test('real writers recover from SIGKILL and a torn temp file without losing any increments', async t => {
  const root = fixture(t);
  const store = openStore(root, scope, model);
  await store.update(increment);
  await assert.rejects(writer(root, `await store.update(() => process.kill(process.pid, 'SIGKILL'));`), { signal: 'SIGKILL' });
  const partial = `${stateFile(store)}.tmp`;
  writeFileSync(partial, '{"count":', { mode: 0o600 });
  assert.equal(store.read().count, 1);
  const results = await Promise.all(Array.from({ length: 5 }, () => writer(root, `
    const counts = [];
    for (let i = 0; i < 12; i++) counts.push((await store.update(s => ({ ...s, count: s.count + 1 }))).count);
    console.log(JSON.stringify(counts));
  `)));
  const counts = results.flatMap(result => JSON.parse(result.stdout)).sort((a, b) => a - b);
  assert.deepEqual(counts, Array.from({ length: 60 }, (_, i) => i + 2));
  assert.equal(store.read().count, 61);
  assert.equal(existsSync(partial), false);
});
