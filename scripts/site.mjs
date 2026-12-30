import { readFileSync, writeFileSync } from 'node:fs';
import { run } from '../src/cli.mjs';
import { renderHtml } from '../src/html.mjs';

const original = await run({ command: 'demo' });
const alternate = await run({ command: 'demo', fixed: true });
if (!original.findings[0]?.interaction || alternate.full.status !== 'clear') {
  throw new Error('The demonstration no longer shows a verified regression and its fix.');
}
const page = renderHtml(original, { alternate });
const output = new URL('../docs/index.html', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(output, 'utf8') !== page) throw new Error('Refresh docs/index.html using npm run build:demo.');
} else {
  writeFileSync(output, page);
}
