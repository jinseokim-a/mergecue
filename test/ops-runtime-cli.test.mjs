import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { serviceStore } from '../src/ops/commands.mjs';
import { observe, recordDeployment } from '../src/ops/model.mjs';
import { createLab } from '../src/ops/replay.mjs';

// This edit was returned by OmO for the two failing pricing assertions. Replay
// it without an API key, while exercising actual Git and Docker end to end.
test('runtime repair CLI replays an edit against deployed data and commits only the verified source', {
  skip: process.env.MERGECUE_DOCKER_TEST !== '1', timeout: 120_000,
}, async t => {
  const lab = createLab();
  t.after(lab.dispose);
  const root = mkdtempSync(join(tmpdir(), 'mergecue-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', lab.cwd, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Regression', '-c', 'user.email=test@example.invalid', ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8', stdio: 'pipe',
  }).trim();
  const write = (path, text) => writeFileSync(join(lab.cwd, path), text);
  const file = 'src/pricing.mjs';
  const regression = 'test/pricing.test.mjs';
  const before = 'export function lineTotal(unitCents, quantity) {\n  return unitCents + quantity;\n}\n';
  mkdirSync(join(lab.cwd, 'test'));
  write(file, before);
  write('order.json', '{"price":1250, "quantity":2}');
  write(regression, `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lineTotal } from '../src/pricing.mjs';
const order = JSON.parse(readFileSync('order.json'));
test('two items', () => assert.equal(lineTotal(order.price, order.quantity), 2500));
test('zero items', () => assert.equal(lineTotal(995, 0), 0));
`);
  git('add', '.');
  git('commit', '-q', '-m', 'Deploy the pricing regression');
  const sha = git('rev-parse', 'HEAD');
  // A dirty data file cannot change the deployed snapshot.
  write('order.json', '{"price":0, "quantity":0}');
  const scope = { service: 'pricing', environment: 'preview' };
  const directory = join(root, 'state');
  const store = serviceStore({ directory, scope });
  const snapshot = await store.update(initial => observe(recordDeployment(initial, {
    ...scope, at: 100, id: 'pricing-1', sha, version: 'v3', source: 'manual',
  }), { at: 110, version: 'v3', status: 500, ok: false, error: 'http', latencyMs: 3 }, { failures: 1 }).state);
  const command = join(root, 'fixture-adapter');
  writeFileSync(command, `#!${process.execPath}
let raw = '';
process.stdin.on('data', chunk => raw += chunk);
process.stdin.on('end', () => {
  const { context } = JSON.parse(raw);
  if (context.mode !== 'test' || context.test.file !== 'test/pricing.test.mjs' || raw.includes('"price":1250')) process.exit(9);
  console.log(JSON.stringify({ before: 'return unitCents + quantity;', after: 'return unitCents * quantity;' }));
});
`, { mode: 0o700 });
  const cli = fileURLToPath(new URL('../bin/mergecue.mjs', import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'repair', '--service', scope.service, '--env', scope.environment,
    '--state', directory, '--repo', lab.cwd, '--file', file, '--test', regression, '--format', 'json',
    '--ai-command', command, '--incident', snapshot.incidents[0].id, '--branch'], { encoding: 'utf8', timeout: 95_000 }));
  assert.equal(result.repair.status, 'applied');
  assert.match(result.repair.reason, /2 failing before, 0 after, 2 checked/);
  assert.equal(git('rev-parse', result.branch + '^'), sha);
  assert.equal(git('diff', '--name-only', sha, result.branch), file);
  assert.equal(git('status', '--porcelain'), 'M order.json');
  assert.equal(store.read().status, 'incident');
});
