import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalyzer } from '../src/graph.mjs';

test('ordinary TS imports used only as types are inconclusive without verbatim emission', () => {
  const analyze = createAnalyzer();
  const files = new Map([
    ['types.ts', 'export type Price = number; export interface Order {total: Price}'],
    ['client.ts', "import { Order, Price as Total } from './types'; export function read(o: Order): Total { return o.total; }"],
  ]);
  const initial = analyze(files);
  assert.deepEqual(initial.issues, []);
  assert.equal(initial.skipped.length, 2);
  assert.ok(initial.skipped.every(x => x.reason === 'implicit-type-import' && x.file === 'client.ts'));
  assert.equal(initial.stats.imports, 0);
  files.set('tsconfig.base.json', '{"compilerOptions":{"verbatimModuleSyntax":true}}');
  files.set('tsconfig.json', '{"extends":"./tsconfig.base"}');
  const verbatim = analyze(files);
  assert.deepEqual(verbatim.issues.map(i => i.symbol), ['Order', 'Price']);
  assert.deepEqual(verbatim.skipped, []);
  files.set('tsconfig.json', '{"extends":"./tsconfig.base", "compilerOptions":{"verbatimModuleSyntax":false}}');
  assert.deepEqual(analyze(files), initial);
});

test('TSX value use remains checked beside erased and explicit type imports from the same provider', () => {
  const analyze = createAnalyzer();
  const files = new Map([
    ['tsconfig.json', '{"compilerOptions":{"paths":{"@app/*":["./src/*"]}}}'],
    ['src/types.ts', 'export interface Card {}; export type Props = {}; export type Color = string;'],
    ['view.tsx', "import {Card, Props, type Color} from '@app/types'; export const view = (p: Props, c: Color) => <Card {...p} color={c}/>;"],
  ]);
  const data = analyze(files);
  assert.deepEqual(data.issues.map(i => [i.kind, i.symbol]), [['missing-export', 'Card']]);
  assert.deepEqual(data.skipped.map(s => s.reason), ['implicit-type-import']);
  assert.equal(data.stats.imports, 1);
});

test('a type assertion does not hide runtime use, and JavaScript always checks named imports', () => {
  const result = createAnalyzer()(new Map([
    ['shape.ts', 'export interface Point {x:number}'],
    ['client.ts', "import {Point} from './shape'; export const p = new Point() as Point;"],
    ['unused.js', "import {Point} from './shape';"],
  ]));
  assert.deepEqual(result.issues.map(i => i.file), ['client.ts', 'unused.js']);
  assert.equal(result.skipped.length, 0);
});

test('verbatim syntax preserves empty runtime requests for inline type specifiers only', () => {
  const analyze = createAnalyzer();
  const files = new Map([
    ['client.ts', [
      "import { type A } from './one.js';",
      "import type { B } from './two.js';",
      "export { type C } from './three.js';",
      "export type { D } from './four.js';",
      "import { type Shape, draw } from './canvas.js'; draw();",
    ].join('\n')],
  ]);
  assert.deepEqual(analyze(files).issues.map(i => i.specifier), ['./canvas.js']);
  files.set('tsconfig.json', '{"compilerOptions":{"verbatimModuleSyntax":true}}');
  const verbatim = analyze(files);
  assert.deepEqual(verbatim.issues.map(i => [i.kind, i.specifier, i.symbol]), [
    ['missing-module', './one.js', ''], ['missing-module', './three.js', ''],
    ['missing-module', './canvas.js', 'draw'],
  ]);
  assert.equal(verbatim.skipped.length, 0);
});

test('intrinsic JSX tags are distinct from component references and member roots', () => {
  const result = createAnalyzer()(new Map([
    ['types.ts', 'export type span = string; export type Box = string; export type kit = string;'],
    ['view.tsx', "import { span, Box, kit } from './types'; export const v = (s: span, b: Box, k: kit) => <span><Box/><kit.Button/></span>;"],
  ]));
  assert.deepEqual(result.issues.map(i => i.symbol), ['Box', 'kit']);
  assert.deepEqual(result.skipped.map(i => i.reason), ['implicit-type-import']);
});
