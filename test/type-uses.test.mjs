import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from '@babel/parser';
import { implicitTypeImports } from '../src/type-uses.mjs';

function program(source, plugins = []) {
  return parse(source, {
    sourceType: 'module', plugins: ['typescript', ...plugins], attachComment: false, createImportExpressions: true,
  }).program;
}

function check(source, expected, plugins) {
  assert.deepEqual(implicitTypeImports(program(source, plugins)), new Set(expected), source);
}

test('returns local names with type evidence, not explicit, unused or mixed imports', () => {
  check(`import { PriceShape, Amount as Total } from './types';
    export function invoice(p: PriceShape, t: Total): void {}`, ['PriceShape', 'Total']);
  check(`import { Account } from './types'; const a: Account = new Account();`, []);
  check(`import type { Explicit } from './a';
    import Model, { type Inline, Unused, Original as Local, Mixed } from './b';
    import './setup';
    const value = Mixed;
    type Items = [Explicit, Inline, Model, Local, Mixed];`, ['Model', 'Local']);
});

test('tracks qualified roots, type queries, heritage and nested type arguments', () => {
  check(`import * as NS from './model';
    import { Base, Item, Key, Result, make, Config, Child } from './types';
    interface View<T extends NS.Inner.Child = Item> extends Base<T> {
      get(key: Key): Result<T>;
    }
    type Factory = typeof make.create;
    class C implements NS.View<Item> {}
    const view = render<Config>();`, ['NS', 'Base', 'Item', 'Key', 'Result', 'make', 'Config']);
});

test('only local sides of type exports count, including exports before imports', () => {
  check(`export type { Row as Public, AlsoValue };
    export { type Local as Alias, AlsoValue as value };
    export type { Remote } from './other';
    import { Row, Local, AlsoValue, Public, Alias, Remote } from './types';`, ['Row', 'Local']);
});

test('property names, labels and remote qualifiers do not create or veto local uses', () => {
  check(`import { Field, Label, Method, Remote, Leaf } from './types';
    interface Options { Field: Field; Method(): void }
    type Shape = [Label: import('./other').Remote.Leaf];
    const obj = { Field: other.Field, Method() { return other?.Field; } };`, ['Field']);
});

test('computed keys in erased signatures differ from computed runtime keys', () => {
  check(`import { Key, Symbols, Runtime, Source } from './types';
    interface Shape { [Key]: typeof Source; [Symbols.read](): void }
    type Record = { [Runtime]: number };
    const item = { [Runtime]: 1 };`, ['Key', 'Symbols', 'Source']);
});

test('runtime positions inside TypeScript expressions still veto a type use', () => {
  for (const expression of ['Value as T', 'Value satisfies T', '<T>Value', 'Value!', 'Value<T>',
    'Value<T>()', 'new Value<T>()', 'typeof Value', 'Value?.field', '({ Value })']) {
    check(`import { Value, T } from './types';
      type Shape = [Value, T]; const result = ${expression};`, ['T']);
  }
  check(`import { A, B, C, D } from './types';
    const a = x as A, b = y satisfies B, c = <C>z, d = fn<D>;`, ['A', 'B', 'C', 'D']);
});

test('class and object runtime keys, initializers, decorators and extends stay checked', () => {
  check(`import { Mark, Base, Key, Init, Param, Method, Field, Index, Kind, Arg, Contract } from './types';
    type All = [Mark, Base, Key, Init, Param, Method, Field, Index, Kind];
    @Mark class C extends Base<Arg> implements Contract {
      [Key] = Init;
      constructor(public x = Param) {}
      [Method]() {}
    }
    const o = { [Field]: data[Index] };
    enum Result { Ready = Kind }`, ['Arg', 'Contract'], ['decorators']);
});

test('JSX component roots and values are runtime uses, not attribute names or type arguments', () => {
  check(`import { List, UI, Item, Data, Prop, Row } from './types';
    type Props = [List, UI, Item, Data, Prop];
    const view = <List<Row> Prop={Data}><UI.Item /></List>;`, ['Item', 'Prop', 'Row'], ['jsx']);
});

test('unmarked exports and TS runtime aliases keep checks', () => {
  for (const statement of ['export { X as Y };', 'export default X;', 'export = X;', 'import Y = X.Item;']) {
    check(`import { X } from './types'; type Shape = X; ${statement}`, []);
  }
});

test('possible shadowing disqualifies the affected name, including type parameter bindings', () => {
  check(`import { A, B, C, D, E, Real } from './types';
    function f<A>(x: A, B: Real) { type C = B; const y: C = x; }
    type M = { [D in 'key']: D };
    declare module 'nested' { import { E } from './other'; type N = E; }`, ['Real']);
});

test('does not mutate the input or share results between calls', () => {
  const ast = program(`import { T } from './types'; let x: T;`);
  const before = structuredClone(ast);
  implicitTypeImports(ast).clear();
  assert.deepEqual(implicitTypeImports(ast), new Set(['T']));
  assert.deepEqual(structuredClone(ast), before);
});

test('deep chains are independent of the JS call stack', () => {
  check(`import { Value, Type } from './types';
    type Pair = [Value, Type${'.Nested'.repeat(12000)}];
    const value = Value${'.field'.repeat(12000)};`, ['Type']);
});
