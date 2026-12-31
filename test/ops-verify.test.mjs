import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyEdit } from '../src/ops/verify.mjs';
import { exampleEdit } from '../src/ops/replay.mjs';
import { runTest } from '../src/ops/runner.mjs';

const file = 'src/invoice.mjs';
const source = exampleEdit.before + '\nexport const total = cents => format(cents);\n';
const imports = () => new Map([
  [file, source], ['src/money.mjs', 'export const formatCents = cents => String(cents);'],
  ['src/not-related.mjs', 'export const unrelated = 777;'],
]);

test('a targeted import edit preserves callers and exposes only relevant export names', async () => {
  const files = imports();
  const result = await verifyEdit({ file, files, propose(context) {
    assert.deepEqual(context.issues[0].providers, [{ path: './money.mjs', exports: ['formatCents'] }]);
    assert.equal(context.mode, 'imports');
    assert.equal(context.source, source);
    assert.doesNotMatch(JSON.stringify(context), /not-related|777|String\(cents\)/);
    return exampleEdit;
  } });
  assert.equal(result.before, source);
  assert.equal(result.after, source.replace(exampleEdit.before, exampleEdit.after));
  assert.equal(files.get(file), source);
});

test('ambiguous star exports can select an existing provider, without changing application logic', async () => {
  const files = imports();
  files.set('src/money.mjs', "export * from './a.mjs'; export * from './b.mjs';");
  for (const name of ['a', 'b']) files.set('src/' + name + '.mjs', 'export const format = x => x;');
  const result = await verifyEdit({ file, files, propose: () => ({ before: './money.mjs', after: './a.mjs' }) });
  assert.match(result.after, /a\.mjs/);
});

test('no AI call without a reproducible problem, eligible source and bounded inputs', async () => {
  for (const text of [undefined, '', 'export const ok = 1;', source + '\nimport "third-party";',
    source + '\nconst password = "example-secret";', source + ' '.repeat(33 * 1024)]) {
    const files = imports();
    files.set(file, text);
    let sent = false;
    await assert.rejects(verifyEdit({ files, file, propose() { sent = true; } }));
    assert.equal(sent, false);
  }
});

test('rejects unrelated changes, unresolved symbols, removing bindings, new skips and invalid responses', async () => {
  const proposed = [
    null, {}, { before: 'x', after: 'y' }, { before: 'format', after: 'formatCents' },
    { before: 'format', after: 'format' }, { before: exampleEdit.before, after: exampleEdit.after + ' throw Error();' },
    { before: 'export const total', after: 'export const price' },
    ...["import 'vendor';", "import { formatCents } from './money.mjs';", "import { format } from 'vendor';",
      "import { other as format } from './money.mjs';", 'const format = () => 0;', '/* ignore */'].map(after => ({
      before: exampleEdit.before, after,
    })),
  ];
  for (const edit of proposed) {
    await assert.rejects(verifyEdit({ file, files: imports(), propose: () => edit }));
  }
});

const pricing = 'src/pricing.mjs';
const regression = 'test/pricing.test.mjs';
const testSource = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { lineTotal } from '../src/pricing.mjs';",
  "test('price in cents for two items', () => assert.equal(lineTotal(1250, 2), 2500));",
  "test('zero items cost zero', () => assert.equal(lineTotal(995, 0), 0));",
].join('\n') + '\n';
const runtime = () => new Map([
  [pricing, 'export function lineTotal(unitCents, quantity) {\n  return unitCents + quantity;\n}\n'],
  [regression, testSource],
]);
const pricingEdit = { before: 'return unitCents + quantity;', after: 'return unitCents * quantity;' };

test('runtime gating requires failure and the identical number of passing tests', async () => {
  const fail = { passed: false, tests: 2, failures: 2 };
  const pass = { passed: true, tests: 2, failures: 0 };
  const options = { files: runtime(), runtimeFiles: runtime(), file: pricing, test: regression };
  let calls = 0;
  const propose = context => {
    calls++;
    assert.equal(context.test.source, testSource);
    return pricingEdit;
  };
  await assert.rejects(verifyEdit({ ...options, propose, run: () => pass }), /must fail/);
  assert.equal(calls, 0);
  for (const green of [fail, { ...pass, tests: 1 }, { ...pass, tests: 0 }, { ...pass, failures: 1 }]) {
    const results = [fail, green];
    await assert.rejects(verifyEdit({ ...options, propose, run: () => results.shift() }), /did not pass/);
  }
  const results = [fail, pass];
  const result = await verifyEdit({ ...options, propose, run(files, target) {
    assert.equal(target, regression);
    assert.equal(files.get(target), testSource);
    return results.shift();
  } });
  assert.equal(result.after, runtime().get(pricing).replace(pricingEdit.before, pricingEdit.after));
});

test('a recorded AI edit is accepted after the real Docker regression changes from red to green', {
  skip: process.env.MERGECUE_DOCKER_TEST !== '1',
}, async () => {
  const result = await verifyEdit({
    file: pricing, files: runtime(), runtimeFiles: runtime(), test: regression, propose: () => pricingEdit, run: runTest,
  });
  assert.match(result.reason, /2 failing before, 0 after, 2 checked/);
});
