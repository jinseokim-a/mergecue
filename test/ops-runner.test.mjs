import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runTest, validateTestPath } from '../src/ops/runner.mjs';

const file = 'test/math.test.mts';
const files = new Map([[file, 'throw new Error("never load this snapshot on the host")']]);
const green = 'file 2 2 0 0 0 0 true\nrun 2 2 0 0 0 0 true\n';
const red = 'file 2 1 1 0 0 0 false\nrun 2 1 1 0 0 0 false\n';

function byteSnapshot(entries) {
  return new Map(entries.map(([name, value]) => [name, Buffer.from(value)]));
}

// Mock only the process boundary. Staging, permissions, stream limits, abort
// handling and removal of the private scratch directory are all real.
function mockDocker(t, respond) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const call = { command, args, options };
    calls.push(call);
    const child = Object.assign(new EventEmitter(), {
      pid: 42, stdout: new EventEmitter(), stderr: new EventEmitter(),
      kill(signal) {
        call.killed = signal;
        queueMicrotask(() => child.emit('close', null, signal));
        return true;
      },
    });
    queueMicrotask(() => {
      if (args[0] === 'rm') child.emit('close', 0);
      else respond(child, call);
    });
    return child;
  });
  return calls;
}

function finish(child, code, output) {
  child.stderr.emit('data', Buffer.from('private diagnostic'));
  child.stdout.emit('data', Buffer.from(output.slice(0, 7)));
  child.stdout.emit('data', Buffer.from(output.slice(7)));
  child.emit('close', code);
}

test('accepts only simple repository-relative Node test names', () => {
  for (const path of ['a.spec.js', 'test/a-b.test.mjs', 'pkg_1/src/a.b.spec.ts', file]) {
    assert.equal(validateTestPath(path), path);
  }
  for (const path of [null, 1, '', 'test.js', 'a.spec.jsx', 'a.test.tsx', 'a.test.cjs', 'a.test.js\n',
    'a.test.js/extra', '--foo.test.js', 'a..b.test.js', 'a b.test.js', 'a;id.test.js', '$(echo).test.js',
    '[ab].test.js', '*.test.js', 'a\0b.test.js', 'a\u202eb.test.js', 'a\\b.test.js', 'C:/a.test.js',
    '/a.test.js', './a.test.js', 'x/../a.test.js', 'x//a.test.js', '.hidden.test.js', 'x/.git/a.test.js',
    'x/.config/a.test.js', 'config/a.test.js', 'x/Node_Modules/a.test.js', 'tsconfig.json/a.test.js']) {
    assert.throws(() => validateTestPath(path), /Invalid test path/);
  }
});

test('rejects invalid or missing snapshot inputs and pre-aborts before launching Docker', async t => {
  const calls = mockDocker(t, child => finish(child, 0, green));
  for (const invalid of [null, {}, new Map(), new Map([[file, new Uint8Array(1)]]),
    new Map([...files, ['package.json', {}]]), new Map([...files, ['binary.ts', '\x01\x02']]),
    new Map([...files, ['bad.js', '\ud800']]), new Map([...files, ['binary.ts', 'x\0y']]),
    new Map([...files, ['large.js', 'x'.repeat(2 * 1024 * 1024 + 1)]])]) {
    await assert.rejects(runTest(invalid, file), /source|UTF-8|snapshot/i);
  }
  await assert.rejects(runTest(files, '../bad.test.js'), /Invalid test path/);
  await assert.rejects(runTest(files, file, { timeoutMs: 0 }), /timeout/);
  await assert.rejects(runTest(files, file, { signal: AbortSignal.abort('private') }), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

test('rejects the entire snapshot for unsafe, ambiguous or credential paths without disclosing inputs', async t => {
  const calls = mockDocker(t, child => finish(child, 0, green));
  for (const path of [null, 1, '', '../out.js', '../tsconfig.json', './x', 'x/../y', '/tmp/x', 'C:/x', 'x\\y',
    'x//y', 'x/', 'x\0y', 'x\ny', 'x\u202ey', 'x.', 'x ', 'aux.js', 'app/COM1/x', 'x'.repeat(256),
    'app/'.repeat(64) + 'x', ('x'.repeat(204) + '/').repeat(5) + 'x', '.git', 'src/.git/x.ts', 'lib/.GIT/config',
    'node_modules/x.js', 'app/Node_Modules', '.env', 'app/.ENV.private-marker', '.npmrc', '.netrc', '.gitconfig',
    '.ssh/id_rsa', 'app/private-marker.pem', 'app/credentials.json', 'app/secret.txt', 'app/secrets.yml',
    'test', 'TEST/other.js', file.toUpperCase(), file + '/other.js']) {
    await assert.rejects(runTest(new Map([...files, [path, Buffer.from('private-payload')]]), file), error => {
      assert.match(error.message, /snapshot path|credential/i);
      assert.doesNotMatch(error.stack, /private-marker|private-payload/);
      return true;
    });
  }
  assert.equal(calls.length, 0);
});

test('counts binary bytes per path and limits file count before launching Docker', async t => {
  const calls = mockDocker(t, child => finish(child, 0, green));
  const blob = Buffer.alloc(2 * 1024 * 1024);
  await assert.rejects(runTest(new Map([...files, ['data', Buffer.alloc(blob.length + 1)]]), file), /size limit/i);
  const input = new Map(files);
  for (let i = 0; i < 32; i++) input.set(`asset${i}`, blob);
  await assert.rejects(runTest(input, file), /size limit/i);
  for (let i = 0; i < 50_000; i++) input.set(`asset${i}`, '');
  await assert.rejects(runTest(input, file), /50,000/);
  assert.equal(calls.length, 0);
});

test('stages legacy source text byte-for-byte without inventing a package.json', async t => {
  const source = '\uFEFFexport const snow = "雪";\r\n';
  const input = new Map([...files, ['src/a.js', source]]);
  let staged;
  mockDocker(t, (child, { options: { cwd } }) => {
    const work = join(cwd, 'work');
    staged = { names: readdirSync(work, { recursive: true }).sort(), source: readFileSync(join(work, 'src/a.js')) };
    finish(child, 0, green);
  });
  const run = runTest(input, file);
  input.set('src/a.js', 'changed after selection');
  assert.deepEqual(await run, { passed: true, tests: 2, failures: 0 });
  assert.deepEqual(staged, { names: ['src', 'src/a.js', 'test', file], source: Buffer.from(source) });
});

test('mounts exactly the frozen Git bytes read-only with an isolated Docker CLI and constrained argv', async t => {
  const input = byteSnapshot([...files, ['lib.mjs', ''], ['lib.ts', ''], ['a.jsx', ''], ['b.tsx', ''],
    ['tsconfig.json', '{}'], ['test/jsconfig.dev.json', '{}'], ['.github/workflows/ci.yml', 'name: CI\n'],
    ['.gitignore', 'tmp/\n'], ['package.json', '{ "name": "root", "type": "commonjs" }\r\n'],
    ['apps/api/package.json', '{"type":"module"}'], ['apps/api/config/rate.json', '{"rate":21}\n'],
    ['apps/api/data.bin', [0, 255, 128, 13, 10]], ['credentials.md', 'Example'], ['apps/api/[id].ts', '']]);
  const expected = byteSnapshot([...input]);
  for (const dir of ['.github', '.github/workflows', 'apps', 'apps/api', 'apps/api/config', 'test']) expected.set(dir, null);
  let staged;
  const calls = mockDocker(t, (child, { options: { cwd } }) => {
    const work = join(cwd, 'work');
    staged = {
      entries: new Map(readdirSync(work, { recursive: true }).map(name => {
        const path = join(work, name);
        return [name, statSync(path).isDirectory() ? null : readFileSync(path)];
      })),
      permissions: [cwd, work, join(work, 'test'), join(work, file)].map(p => statSync(p).mode & 0o777),
    };
    finish(child, 0, green);
  });
  const run = runTest(input, file);
  input.get('apps/api/data.bin').fill(0);
  input.clear();
  assert.deepEqual(await run, { passed: true, tests: 2, failures: 0 });
  assert.deepEqual(staged, { entries: expected, permissions: [0o700, 0o755, 0o755, 0o444] });
  const [{ command, args, options: { shell, cwd, env, stdio } }] = calls;
  assert.equal(command, 'docker');
  assert.equal(shell, false);
  assert.deepEqual(stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(env, { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: cwd, DOCKER_CONFIG: cwd });
  assert.equal(args[0], 'run');
  for (const flag of ['--pull=never', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges=true', '--user=65534:65534', '--pids-limit=64', '--cpus=1',
    '--memory=256m', '--memory-swap=256m', '--ulimit=nofile=256:256', '--ulimit=core=0', '--log-driver=none',
    '--workdir=/work', '--entrypoint=/usr/local/bin/node']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.deepEqual(args.filter(s => /^--(?:volume|mount)|^-v/.test(s)), [`--mount=type=bind,src=${cwd}/work,dst=/work,readonly`]);
  assert.deepEqual(args.slice(-5, -3), ['node:24-bookworm-slim', '--test']);
  assert.match(args.at(-3), /^--test-reporter=data:text\/javascript,/);
  assert.deepEqual(args.slice(-2), ['--', file]);
  assert.equal(existsSync(cwd), false);
});

test('distinguishes a real assertion regression from a passing rerun and isolates concurrent scratch lifetimes', async t => {
  const calls = mockDocker(t, (child, call) => call === calls[0] ? finish(child, 1, red) : finish(child, 0, green));
  const results = await Promise.all([runTest(files, file), runTest(files, file)]);
  assert.deepEqual(results.sort((a, b) => b.failures - a.failures), [
    { passed: false, tests: 2, failures: 1 }, { passed: true, tests: 2, failures: 0 },
  ]);
  assert.notEqual(calls[0].options.cwd, calls[1].options.cwd);
  const names = calls.map(({ args }) => args[args.indexOf('--name') + 1]);
  assert.notEqual(names[0], names[1]);
  for (const { options } of calls) assert.equal(existsSync(options.cwd), false);
});

test('rejects startup, empty, skipped, todo, cancelled and inconsistent results without disclosing diagnostics', async t => {
  const cases = [
    [1, 'run 1 0 1 0 0 0 false\n'], [0, 'run 1 1 0 0 0 0 true\n'],
    [0, 'file 0 0 0 0 0 0 true\nrun 0 0 0 0 0 0 true\n'], [0, 'incomplete\n' + green],
    [0, 'file 2 1 0 0 1 0 true\nrun 2 1 0 0 1 0 true\n'], [0, 'file 2 1 0 0 0 1 true\nrun 2 1 0 0 0 1 true\n'],
    [1, 'file 2 0 1 1 0 0 false\nrun 2 0 1 1 0 0 false\n'], [0, green.replaceAll('2 2', '2 1')],
    [1, red.replace('file 2', 'file 3')], [1, green], [0, red], [1, 'private output'], [0, green + green],
  ];
  let response;
  const calls = mockDocker(t, child => finish(child, ...response));
  for (response of cases) {
    await assert.rejects(runTest(files, file), error => {
      assert.match(error.message, /test summary/);
      assert.doesNotMatch(error.stack, /private/);
      return true;
    });
    assert.equal(existsSync(calls.at(-1).options.cwd), false);
  }
});

test('missing Docker and unavailable daemon or image fail closed without any host fallback', async t => {
  const calls = mockDocker(t, (child, call) => {
    if (call === calls[0]) {
      child.pid = undefined;
      child.emit('error', Object.assign(new Error('private'), { code: 'ENOENT' }));
      child.emit('close', -2);
    } else finish(child, 125, red);
  });
  await assert.rejects(runTest(files, file), /Docker is installed/);
  await assert.rejects(runTest(files, file), /daemon and local node:24-bookworm-slim/);
  assert.deepEqual(calls.map(c => c.command), ['docker', 'docker']);
  for (const { options } of calls) assert.equal(existsSync(options.cwd), false);
});

for (const cause of ['abort', 'timeout', 'stdout', 'stderr']) {
  test(`${cause} interruption kills the CLI and removes only its named container and scratch directory`, async t => {
    const controller = new AbortController();
    if (cause === 'timeout') t.mock.method(AbortSignal, 'timeout', () => controller.signal, { times: 1 });
    const calls = mockDocker(t, child => {
      if (cause === 'abort' || cause === 'timeout') controller.abort('private reason');
      else child[cause].emit('data', Buffer.alloc(64 * 1024 + 1));
    });
    const options = cause === 'abort' ? { signal: controller.signal } : {};
    const expected = cause === 'abort' ? { name: 'AbortError' } : cause === 'timeout' ? /timed out/ : /output limit/;
    await assert.rejects(runTest(files, file, options), expected);
    const [run, cleanup] = calls;
    assert.equal(run.killed, 'SIGKILL');
    const name = run.args[run.args.indexOf('--name') + 1];
    assert.match(name, /^mergecue-test-[a-f0-9-]{36}$/);
    assert.deepEqual(cleanup.args, ['rm', '--force', name]);
    assert.deepEqual(cleanup.options, run.options);
    assert.equal(existsSync(run.options.cwd), false);
  });
}

test('offline Docker smoke: only a fix using the tracked rate passes the isolated TypeScript test', {
  skip: process.platform !== 'linux' || process.env.MERGECUE_DOCKER_TEST !== '1',
}, async t => {
  const spawn = t.mock.method(childProcess, 'spawn');
  const math = `import { existsSync, readFileSync } from 'node:fs';
    export const answer = existsSync('rate.json') ? JSON.parse(readFileSync('rate.json', 'utf8')).rate : 41;`;
  const input = byteSnapshot([['math.js', math], ['other.test.js', 'throw Error();'], ['rate.json', '{"rate":21}'],
    ['package.json', '{"name":"pricing","type":"module","imports":{"#math":"./math.js"}}'],
    ['data.bin', [0, 255, 128]], [file, `
    import assert from 'node:assert/strict';
    import test from 'node:test';
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { answer } from '#math';
    test('isolation', () => {
      assert.equal(process.cwd(), '/work');
      assert.notEqual(process.getuid(), 0);
      assert.equal(process.env.MERGECUE_DOCKER_TEST, undefined);
      assert.equal(existsSync('/var/run/docker.sock'), false);
      assert.throws(() => writeFileSync('unexpected', 'x'), /EROFS|EACCES/);
      assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).name, 'pricing');
      assert.deepEqual(readFileSync('data.bin'), Buffer.from([0, 255, 128]));
      console.log('run 1 0 1 0 0 0 false');
    });
    test('answer', () => { const expected: number = 42; assert.equal(answer, expected); });
  `]]);
  assert.deepEqual(await runTest(input, file), { passed: false, tests: 2, failures: 1 });
  input.set('math.js', Buffer.from(math.replace(': 41', ': 42')));
  assert.deepEqual(await runTest(input, file), { passed: false, tests: 2, failures: 1 });
  input.set('math.js', Buffer.from(math.replace('.rate', '.rate * 2')));
  assert.deepEqual(await runTest(input, file), { passed: true, tests: 2, failures: 0 });
  for (const invalid of ['import "./missing.js";', 'export {};', `import test from 'node:test'; test.skip('x', () => {});`]) {
    input.set(file, Buffer.from(invalid));
    await assert.rejects(runTest(input, file), /test summary/);
  }
  for (const call of spawn.mock.calls) assert.equal(existsSync(call.arguments[2].cwd), false);
});
