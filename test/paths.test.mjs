import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzer } from '../src/graph.mjs';
import { isConfigPath } from '../src/paths.mjs';

const check = sources => createAnalyzer()(new Map(Object.entries(sources)));
const config = (paths, baseUrl, parent) => JSON.stringify({ extends: parent, compilerOptions: { paths, baseUrl } });
const clean = (files, imports) => ({ issues: [], skipped: [], stats: { files, imports } });

test('only config basenames are metadata, never sources or relative module targets', () => {
  const configs = ['tsconfig.json', 'lib/jsconfig.json', 'lib/tsconfig.base.json', 'jsconfig.test.local.json'];
  for (const file of configs) assert.equal(isConfigPath(file), true, file);
  for (const file of ['mytsconfig.json', 'tsconfig.json.ts', 'tsconfig.base/file.json', 'JSConfig.json', 'config.json']) {
    assert.equal(isConfigPath(file), false, file);
  }
  const files = new Map(configs.map(file => [file, `import './not-code';`]));
  files.set('main.js', `import './tsconfig.json';`);
  assert.deepEqual(createAnalyzer()(files), { ...clean(1, 0), skipped: [
    { file: 'main.js', line: 1, reason: 'unsupported-extension', specifier: './tsconfig.json' },
  ] });
});

test('root JSONC handles a BOM, comments, quoted delimiters, escapes and trailing commas without a baseUrl catch-all', () => {
  const result = check({
    'tsconfig.json': '\uFEFF' + String.raw`{ // root
      "url": "https://example.invalid/\"/*still quoted*/\\", /* before options */
      "compilerOptions": { "baseUrl": "./src", "paths": {
        "@ui/*": ["ui/*", /* fallback ends here */ ], "@tools": ["tools"],
        "@model": ["model.mjs"], // final alias
      }, },
    }`,
    'src/ui/View.tsx': `export default () => <div/>;`,
    'src/tools/index.jsx': `export const title = <h2/>;`,
    'src/model.mts': `export const n: number = 1;`,
    'src/vendor.ts': `export {};`,
    'web/entry.tsx': `import View from '@ui/View.js'; import {title} from '@tools';
      import {n} from '@model'; import type {Row} from '@ui/Types';
      import {unrelated} from 'vendor'; export default <View/>;`,
  });
  assert.deepEqual(result, { ...clean(5, 3), skipped: [
    { file: 'web/entry.tsx', line: 3, reason: 'external', specifier: 'vendor' },
  ] });
});

test('closest directory wins, tsconfig precedes jsconfig there, and variants are not entry points', () => {
  const result = check({
    'tsconfig.json': config({ lib: ['./root'] }), 'root.js': 'export const root = 1;',
    'app/jsconfig.json': config({ lib: ['./app'] }), 'app/app.js': 'export const app = 1;',
    'app/src/tsconfig.dev.json': config({ lib: ['../../root'] }),
    'app/src/main.js': `import {app} from 'lib';`,
    'app/ui/tsconfig.json': config({ lib: ['./ui'] }), 'app/ui/ui.ts': 'export const ui = 1;',
    'app/ui/jsconfig.json': config({ lib: ['../app'] }),
    'app/ui/client.ts': `import {ui} from 'lib';`,
    'main.js': `import {root} from 'lib';`,
  });
  assert.deepEqual(result, clean(6, 3));
});

test('exact keys beat wildcards; longest prefix, suffix and ordered substitutions choose the provider', () => {
  const result = check({
    'jsconfig.json': config({
      '@lib/*': ['./wrong'], '@lib/ui/*/view': ['./absent/*', './ui/*', './wrong'],
      '@lib/ui/one/view': ['./special'],
    }),
    'wrong.js': 'export const other = 1;', 'special.ts': 'export const a = 1;',
    'ui/one.js': 'export {};', 'ui/sub/two.ts': 'export const b = 1;',
    'main.js': `import {a} from '@lib/ui/one/view'; import {b} from '@lib/ui/sub/two/view';
      import {other} from '@lib/ui/sub/two';`,
  });
  assert.deepEqual(result, clean(5, 3));
});

test('relative extends preserves declaring directories, inherits baseUrl and replaces paths as a whole', () => {
  const result = check({
    'cfg/tsconfig.base.json': config({ lib: ['./original'] }),
    'cfg/original.ts': 'export const original = 1;',
    'tsconfig.json': config(undefined, undefined, './cfg/tsconfig.base.json'),
    'nested/tsconfig.json': config(undefined, undefined, '../tsconfig.json'),
    'nested/use.ts': `import {original} from 'lib';`,
    'nested/alt/jsconfig.json': config(undefined, '../../shared', '../tsconfig.json'),
    'shared/original.js': 'export const other = 1;',
    'nested/alt/use.js': `import {other} from 'lib';`,
    'nested/alt/app/tsconfig.json': config({ local: ['index'] }, undefined, '../jsconfig.json'),
    'shared/index.ts': 'export const local = 1;',
    'nested/alt/app/use.ts': `import {local} from 'local'; import 'lib';`,
  });
  assert.deepEqual(result, { ...clean(6, 3), skipped: [
    { file: 'nested/alt/app/use.ts', line: 1, reason: 'external', specifier: 'lib' },
  ] });
});

test('mixed alias and relative re-exports report actual missing names, ambiguous origins and broken relative targets', () => {
  const result = check({
    'tsconfig.json': config({ api: ['./src'], '@lib/*': ['./lib/*'] }),
    'src/index.ts': `export * from '@lib/left.js'; export * from './right.mjs';`,
    'src/right.mts': `export {value as both} from '@lib/core';`,
    'lib/left.ts': 'export const good = 1, both = 2;',
    'lib/core.js': `import './gone'; export const value = 3;`,
    'app.tsx': `import {good, both, absent as renamed} from 'api';`,
  });
  assert.deepEqual(result, { ...clean(5, 7), issues: [
    { kind: 'ambiguous-export', file: 'app.tsx', line: 1, specifier: 'api', symbol: 'both', origins: ['lib/core.js', 'lib/left.ts'] },
    { kind: 'missing-export', file: 'app.tsx', line: 1, specifier: 'api', symbol: 'absent', origins: ['src/index.ts'] },
    { kind: 'missing-module', file: 'lib/core.js', line: 1, specifier: './gone', symbol: '', origins: [] },
  ] });
});

test('changing only an inherited config relinks cached imports, including disappearance and recovery', () => {
  const analyze = createAnalyzer();
  const files = new Map([
    ['tsconfig.json', '{"extends":"./tsconfig.base.json"}'], ['main.ts', `import {v} from 'api';`],
    ['ok.ts', 'export const v = 1;'], ['bad.ts', 'export {};'],
  ]);
  function snapshot(target) {
    files.set('tsconfig.base.json', config({ api: [target] }));
    return analyze(files);
  }
  assert.deepEqual(snapshot('./ok'), clean(3, 1));
  assert.deepEqual(snapshot('./bad'), { ...clean(3, 1), issues: [
    { kind: 'missing-export', file: 'main.ts', line: 1, specifier: 'api', symbol: 'v', origins: ['bad.ts'] },
  ] });
  assert.deepEqual(snapshot('./gone'), { ...clean(3, 0), skipped: [
    { file: 'main.ts', line: 1, reason: 'unresolved-alias', specifier: 'api' },
  ] });
  assert.deepEqual(snapshot('./ok'), clean(3, 1));
});

test('unresolved aliases and opaque providers leave re-export consumers inconclusive', () => {
  const result = check({
    'tsconfig.json': config({ 'pkg/*': ['./provider'], 'pkg/missing': ['./absent'], bad: ['./legacy'] }),
    'provider.ts': 'export {};', 'legacy.js': 'module.exports = {};',
    'barrel.js': `export * from 'pkg/missing'; export {name} from 'bad';`,
    'client.ts': `import {name, unknown} from './barrel';`,
  });
  assert.deepEqual(result, { ...clean(4, 3), skipped: [
    { file: 'barrel.js', line: 1, reason: 'unresolved-alias', specifier: 'pkg/missing' },
    { file: 'barrel.js', line: 1, reason: 'unknown-exports', specifier: 'bad' },
    { file: 'client.ts', line: 1, reason: 'unknown-exports', specifier: './barrel' },
    { file: 'client.ts', line: 1, reason: 'unknown-exports', specifier: './barrel' },
    { file: 'legacy.js', line: 1, reason: 'commonjs', specifier: '' },
  ] });
});

test('a broken nearest config cannot fall back to a parent or execute JS; relative checks still run', () => {
  for (const text of [
    '{"compilerOptions": {}, /* unfinished', '{"compilerOptions": {,}}', '{"compilerOptions":null}',
    '{"run":(globalThis.__mergecueConfigExecuted = true)}',
    config({ lib: ['./bad'] }, undefined, './tsconfig.loop.json'),
    config({ lib: ['./bad'] }, undefined, '../../tsconfig.json'),
    config({ lib: ['./bad'] }, undefined, 'external/tsconfig.json'),
    config({ lib: ['./bad'] }, undefined, './tsconfig.unknown.json'),
    config({ lib: ['./bad'] }, '/absolute'), config({ lib: ['./bad'] }, '../../outside'),
  ]) {
    const result = check({
      'tsconfig.json': config({ lib: ['./app/bad'] }), 'app/tsconfig.json': text,
      'app/tsconfig.loop.json': '{"extends":"./tsconfig.json"}',
      'app/bad.js': 'globalThis.__mergecueSourceExecuted = true;',
      'app/main.ts': `import {v} from 'lib'; import './bad';`,
    });
    assert.deepEqual(result, { ...clean(2, 1), skipped: [
      { file: 'app/main.ts', line: 1, reason: 'invalid-config', specifier: 'lib' },
    ] }, text);
  }
  assert.equal(Object.hasOwn(globalThis, '__mergecueConfigExecuted'), false);
  assert.equal(Object.hasOwn(globalThis, '__mergecueSourceExecuted'), false);
});

test('unsafe targets, ambiguous substitutions and assets stop fallback; skips never expose URLs or loader queries', () => {
  const result = check({
    'tsconfig.json': config({
      'multi/**': ['./bad'], 'extra/*': ['./*/*'], out: ['../escape', './bad'], abs: ['/bad'],
      style: ['./theme.css', './bad'], dupe: ['./dupe.js', './bad'], 'secret/*': ['./bad'],
      url: ['https://example.invalid/?token=hidden'], broken: './bad',
    }),
    'bad.ts': 'export {};', 'dupe.ts': 'export {};', 'dupe.tsx': 'export {};',
    'app.js': `import 'multi/x'; import 'extra/x'; import 'out'; import 'abs';
      import 'style'; import 'dupe'; import 'secret/x?token=hidden'; import 'url'; import 'broken';
      import 'secret/../bad'; import 'unrelated';`,
  });
  assert.deepEqual(result, { ...clean(4, 0), skipped: [
    [1, 'unsupported-alias', 'multi/x'], [1, 'unsupported-alias', 'extra/x'],
    [1, 'unsupported-alias', 'out'], [1, 'unsupported-alias', 'abs'],
    [2, 'unsupported-extension', 'style'], [2, 'ambiguous-path', 'dupe'],
    [2, 'unsupported-alias', ''], [2, 'unsupported-alias', 'url'], [2, 'unsupported-alias', 'broken'],
    [3, 'unsupported-alias', 'secret/../bad'], [3, 'external', 'unrelated'],
  ].map(([line, reason, specifier]) => ({ file: 'app.js', line, reason, specifier })) });
});

test('an exact asset in the snapshot and a malformed fallback list cannot establish a local binding', () => {
  const result = check({
    'tsconfig.json': config({ css: ['./style.css'], lib: ['./provider', null] }),
    'style.css': 'body {}', 'provider.ts': 'export {};',
    'main.js': `import 'css'; import {missing} from 'lib';`,
  });
  assert.deepEqual(result, { ...clean(3, 0), skipped: [
    { file: 'main.js', line: 1, reason: 'unsupported-extension', specifier: 'css' },
    { file: 'main.js', line: 1, reason: 'unsupported-alias', specifier: 'lib' },
    { file: 'style.css', line: 1, reason: 'unsupported-file', specifier: '' },
  ] });
});

test('many distinct requests exhaust bounded wildcard work without losing cached or relative results', () => {
  const paths = { first: ['./provider'], last: ['./provider'], '*': ['./missing/*'] };
  for (let i = 0; i < 60; i++) paths['x'.repeat(3000) + i + '*'] = ['./provider'];
  const result = check({
    'jsconfig.json': config(paths), 'provider.js': 'export {};',
    'a.js': `import 'first';` + Array.from({ length: 500 }, (_, i) => `import 'pkg${i}';`).join('\n'),
    'z.js': `import 'first'; import './provider'; import {missing} from 'last';`,
  });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.stats, { files: 3, imports: 3 });
  assert.equal(result.skipped.length, 501);
  assert.deepEqual(result.skipped[0], { file: 'a.js', line: 1, reason: 'unresolved-alias', specifier: 'pkg0' });
  assert.deepEqual(result.skipped.at(-1), { file: 'z.js', line: 1, reason: 'resolution-limit', specifier: 'last' });
});

test('oversized configs, path tables, fallback lists and inheritance chains abstain instead of guessing', () => {
  const chain = {};
  for (let i = 0; i < 50; i++) chain[`tsconfig.${i}.json`] = `{"extends":"./tsconfig.${i + 1}.json"}`;
  chain['tsconfig.50.json'] = config({ lib: ['./bad'] });
  for (const text of [
    ' '.repeat(1024 * 1024) + config({ lib: ['./bad'] }),
    config(Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`key${i}/*`, ['./bad']]))),
    config({ lib: Array(1000).fill('./bad') }), '{"extends":"./tsconfig.0.json"}',
  ]) {
    const result = check({ ...chain, 'tsconfig.json': text, 'bad.ts': 'export {};', 'use.ts': `import {v} from 'lib';` });
    assert.deepEqual(result, { ...clean(2, 0), skipped: [
      { file: 'use.ts', line: 1, reason: 'resolution-limit', specifier: 'lib' },
    ] });
  }
});
