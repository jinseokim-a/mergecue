import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzer } from '../src/graph.mjs';

const check = sources => createAnalyzer()(new Map(Object.entries(sources)));
const clean = (files, imports) => ({ issues: [], skipped: [], stats: { files, imports } });

test('only #41 + #42 + #43 makes format ambiguous; an explicit re-export fixes it', () => {
  const analyze = createAnalyzer();
  for (let mask = 0; mask < 8; mask++) {
    const files = new Map([
      ['money.mjs', 'export function format(price) { return price.toFixed(2); }'],
      ['date.mjs', mask & 2 ? 'export const format = date => date.toISOString();' : 'export const now = Date.now;'],
      ['index.mjs', `export * from './money.mjs';` + (mask & 1 ? `\nexport * from './date.mjs';` : '')],
    ]);
    if (mask & 4) files.set('client.mjs', `// consumer\nimport { format } from './index.mjs';`);
    const expected = clean(files.size, 1 + (mask & 1) + (mask >> 2));
    if (mask === 7) expected.issues.push({
      kind: 'ambiguous-export', file: 'client.mjs', line: 2, specifier: './index.mjs',
      symbol: 'format', origins: ['date.mjs', 'money.mjs'],
    });
    assert.deepEqual(analyze(files), expected, `combination ${mask}`);
    if (mask === 7) {
      files.set('index.mjs', files.get('index.mjs') + `\nexport {format} from './money.mjs';`);
      assert.deepEqual(analyze(files), clean(4, 4));
    }
  }
});

test('missing modules use the requesting line and original symbol, including bare linkage checks', () => {
  const result = check({ 'app.js': `import './init';
    import * as ns from '../utils.js';
    import first, {
      absent as alias
    } from './gone.mjs';
    export * from './star.ts';
    export { missing as other } from './named.tsx';
    export * as all from './names.mts';
    export {} from './empty.jsx';` });
  const requests = [[1, './init', ''], [2, '../utils.js', ''], [3, './gone.mjs', 'default'],
    [4, './gone.mjs', 'absent'], [6, './star.ts', ''], [7, './named.tsx', 'missing'],
    [8, './names.mts', ''], [9, './empty.jsx', '']];
  assert.deepEqual(result, { ...clean(1, 8), issues: requests.map(([line, specifier, symbol]) => ({
    kind: 'missing-module', file: 'app.js', line, specifier, symbol, origins: [],
  })) });
});

test('star excludes default; direct re-exports are consumers, including default aliases', () => {
  const result = check({
    'values.js': `export default 1; export const ok = 2;`,
    'api.js': `export * from './values.js'; export {default as value, bad as other} from './values.js';`,
    'main.js': `import fallback, {ok, value} from './api.js';`,
  });
  assert.deepEqual(result, { ...clean(3, 6), issues: [
    { kind: 'missing-export', file: 'api.js', line: 1, specifier: './values.js', symbol: 'bad', origins: ['values.js'] },
    { kind: 'missing-export', file: 'main.js', line: 1, specifier: './api.js', symbol: 'default', origins: ['api.js'] },
  ] });
});

test('diamonds agree on original named, default and namespace bindings, even through local aliases', () => {
  const result = check({
    'base.js': `export default class Model {} export { Model }; const x = 1; export { x as 'a-b', x as y };`,
    'left.js': `export {default as M, 'a-b' as value} from './base.js'; export * as ns from './base.js';`,
    'right.js': `export { renamed as value, all as ns, Model as M };
      import { y as renamed, Model } from './base.js'; import * as all from './base.js';`,
    'api.js': `export * from './left.js'; export * from './right.js';`,
    'main.js': `import {value, M, ns} from './api.js';`,
  });
  assert.deepEqual(result, clean(5, 11));
});

test('distinct bindings in one provider conflict; a default expression is not a live alias', () => {
  const result = check({
    'base.js': `export const x = 1; export default x;`,
    'left.js': `export {x as value} from './base.js';`,
    'right.js': `export {default as value} from './base.js';`,
    'api.js': `export * from './left.js'; export * from './right.js';`,
    'main.js': `import {value} from './api.js';`,
  });
  assert.deepEqual(result, { ...clean(5, 5), issues: [{ kind: 'ambiguous-export', file: 'main.js',
    line: 1, specifier: './api.js', symbol: 'value', origins: ['base.js'] }] });
});

test('ambiguity traces through renamed forwards and diamonds to sorted, unique definitions', () => {
  const result = check({
    'z.js': 'export const a = 1;',
    'a.js': 'export const b = 1;',
    'bridge.js': `export {a as value} from './z.js';`,
    'other.js': `import {b as v} from './a.js'; export {v as value};`,
    'middle.js': `export * from './other.js'; export * from './bridge.js';`,
    'index.js': `export * from './bridge.js'; export * from './middle.js';`,
    'user.js': `import {value as alias} from './index.js';`,
  });
  assert.deepEqual(result, { ...clean(7, 7), issues: [{ kind: 'ambiguous-export', file: 'user.js',
    line: 1, specifier: './index.js', symbol: 'value', origins: ['a.js', 'z.js'] }] });
});

test('cycles find an exit through either entry, revisit renamed exports, and terminate for missing names', () => {
  const result = check({
    'a.js': `export * from './b.js'; export * from './c.js'; export {viaB as final} from './b.js';`,
    'b.js': `export * from './a.js'; export {x as viaB} from './a.js';`,
    'c.js': `export let x = 1;`,
    // Resolve a.final -> b.viaB -> a.x before checking those re-exports individually.
    '0-user.js': `import {final, x} from './a.js';\nimport {x as y, gone} from './b.js';`,
  });
  assert.deepEqual(result, { ...clean(4, 9), issues: [{ kind: 'missing-export', file: '0-user.js', line: 2,
    specifier: './b.js', symbol: 'gone', origins: ['b.js'] }] });
});

test('TS, MTS, JSX and TSX link via emitted names, extensionless and index paths without type requests', () => {
  const result = check({
    'pkg/model.ts': `export interface Row { n: number }; export enum Mode { On, Off }
      export function read<T>(x: T): T; export function read<T>(x: T) { return x; }
      export const { key: {items: [head = 0, , ...tail]}, ...rest } = read(input), next = 1;`,
    'pkg/ui.tsx': `import type { Missing } from './types.js'; import { type Row, read, head } from './model.js';
      export default function Table({row}: { row: Row }) { return <div>{read(row.n) + head}</div>; }`,
    'pkg/tools/index.mts': `export type * from '../types.js'; export {type Foo} from './gone.mjs';
      export { type Row, Mode, tail, rest, next } from '../model';`,
    'view.jsx': `export const title = <h1>Hello</h1>;`,
    'app.tsx': `import Table from './pkg/ui.js'; import {title} from './view';
      import { Mode, tail } from './pkg/tools/index.mjs'; import {rest, next} from './pkg/tools';
      import {type Unused} from './not-here'; export default <Table row={{n: Mode.On}} />;`,
  });
  assert.deepEqual(result, clean(5, 12));
});

test('interfaces, ambient declarations and type aliases cannot satisfy runtime JS imports', () => {
  const result = check({
    'types.ts': `export default interface Default {}; export declare function fn(): void;
      export interface Shape {}; export type Key = string; declare const hidden: string; export {hidden as alias};
      import type { Row } from './rows.js'; export {Row};`,
    'main.js': `import fallback, {fn, Shape, Key, alias, Row} from './types.js';`,
  });
  assert.deepEqual(result, { ...clean(2, 6), issues: ['default', 'fn', 'Shape', 'Key', 'alias', 'Row'].map(symbol => ({
    kind: 'missing-export', file: 'main.js', line: 1, specifier: './types.js', symbol, origins: ['types.ts'],
  })) });
});

test('type-only TS import assignments and default identifiers do not create runtime exports', () => {
  const result = check({
    'types.ts': `import type Mod = require('./foo'); export {Mod}; interface I {} export default I;`,
    'client.js': `import value, {Mod} from './types.js';`,
  });
  assert.deepEqual(result, { ...clean(2, 2), issues: ['default', 'Mod'].map(symbol => ({
    kind: 'missing-export', file: 'client.js', line: 1, specifier: './types.js', symbol, origins: ['types.ts'],
  })) });
});

test('unchanged consumers relink when paths become ambiguous, exact, broken or absent', () => {
  const analyze = createAnalyzer();
  const files = new Map([['main.ts', `import {v} from './api.js';`], ['api.ts', 'export const v = 1;']]);
  assert.deepEqual(analyze(files), clean(2, 1));
  files.set('api.tsx', 'export const unrelated = 1;');
  assert.deepEqual(analyze(files), { ...clean(3, 0), skipped: [
    { file: 'main.ts', line: 1, reason: 'ambiguous-path', specifier: './api.js' },
  ] });
  files.set('api.js', 'export {};');
  assert.deepEqual(analyze(files), { ...clean(4, 1), issues: [{ kind: 'missing-export', file: 'main.ts',
    line: 1, specifier: './api.js', symbol: 'v', origins: ['api.js'] }] });
  files.set('api.js', 'export const v = 2;');
  assert.deepEqual(analyze(files), clean(4, 1));
  assert.deepEqual(analyze(new Map([['main.ts', files.get('main.ts')]])).issues[0].kind, 'missing-module');
  assert.deepEqual(analyze(new Map()), clean(0, 0));
});

test('opaque stars propagate uncertainty, not default or explicitly shadowed names', () => {
  const files = new Map([
    ['z.js', `export * from 'outside'; export const sure = 5;`],
    ['barrel.js', `export * from './z.js'; export const sure = 2;`],
    ['client.js', `import fallback, {unknown, sure} from './barrel.js';`],
  ]);
  const analyze = createAnalyzer();
  const expected = { ...clean(3, 4), issues: [{ kind: 'missing-export', file: 'client.js',
    line: 1, specifier: './barrel.js', symbol: 'default', origins: ['barrel.js'] }], skipped: [
    { file: 'client.js', line: 1, reason: 'unknown-exports', specifier: './barrel.js' },
    { file: 'z.js', line: 1, reason: 'external', specifier: 'outside' },
  ] };
  assert.deepEqual(analyze(files), expected);
  assert.deepEqual(analyze(new Map([...files].reverse())), expected);
});

test('missing star targets, CommonJS and malformed providers do not cause downstream false positives', () => {
  const result = check({
    'client.js': `import {a} from './barrel';\nimport foo from './cjs';\nimport {b} from './bad.js';`,
    'barrel.js': `export * from './missing.js';`,
    'cjs.js': `module.exports = require('./not-an-esm-edge');`,
    'bad.js': `\nexport const hidden = 'do-not-print`,
  });
  assert.deepEqual(result, { ...clean(4, 4), issues: [{ kind: 'missing-module', file: 'barrel.js',
    line: 1, specifier: './missing.js', symbol: '', origins: [] }], skipped: [
    { file: 'bad.js', line: 2, reason: 'syntax-error', specifier: '' },
    { file: 'cjs.js', line: 1, reason: 'commonjs', specifier: '' },
    { file: 'client.js', line: 1, reason: 'unknown-exports', specifier: './barrel' },
    { file: 'client.js', line: 2, reason: 'unknown-exports', specifier: './cjs' },
    { file: 'client.js', line: 3, reason: 'unknown-exports', specifier: './bad.js' },
  ] });
});

test('local require and a parameter passed to a function do not turn ESM into CommonJS', () => {
  const result = check({
    'mod.js': `export function inspect(exports) { return console.log(exports); }
      const require = () => 1; export const value = require();`,
    'main.js': `import {inspect, value} from './mod.js';`,
  });
  assert.deepEqual(result, clean(2, 2));
});

test('only static code paths count; dynamic expressions, loader secrets and source text stay private', () => {
  const result = check({ 'theme.css.ts': 'export {};', 'x.js': `throw new Error('never run this'); // import './fake.js';
    const text = "export * from './not-code'";
    import 'pkg';
    import './theme.css';
    import json from './data.json' with { type: 'json' };
    import './legacy.cjs';
    import './worker.js?token=do-not-print';
    function load() { return import('./lazy.js'); }
    const other = () => import(privateValue + 'do-not-print');` });
  assert.deepEqual(result, { ...clean(2, 0), skipped: [
    [3, 'external', 'pkg'], [4, 'unsupported-extension', './theme.css'],
    [5, 'unsupported-extension', './data.json'], [6, 'unsupported-extension', './legacy.cjs'],
    [7, 'unsupported-specifier', ''], [8, 'dynamic-import', './lazy.js'], [9, 'dynamic-import', ''],
  ].map(([line, reason, specifier]) => ({ file: 'x.js', line, reason, specifier })) });
});

test('deep re-export chains and cycles are independent of the JS stack size', () => {
  const files = new Map([['client.js', `import {x} from './m0.js';`]]);
  for (let i = 0; i < 6000; i++) files.set(`m${i}.js`, `export {x} from './m${i + 1}.js';`);
  files.set('m6000.js', `export * from './m0.js'; export const x = 1;`);
  assert.deepEqual(createAnalyzer()(files), clean(6002, 6002));
});

test('large and excessively nested syntax is inconclusive, not a crash or a missing export', () => {
  const result = check({
    'large.js': ' '.repeat(2 ** 21),
    'deep.js': '('.repeat(20000) + '1' + ')'.repeat(20000),
    'main.js': `import {a} from './large.js'; import {b} from './deep.js';`,
  });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.skipped.map(note => [note.file, note.reason]), [
    ['deep.js', 'parser-limit'], ['large.js', 'file-too-large'],
    ['main.js', 'unknown-exports'], ['main.js', 'unknown-exports'],
  ]);
});
