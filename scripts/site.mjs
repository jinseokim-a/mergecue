import { readFileSync, writeFileSync } from 'node:fs';
import { run } from '../src/cli.mjs';
import { renderHtml } from '../src/html.mjs';
import { createReplay } from '../src/ops/replay.mjs';
import { renderIncidents } from '../src/ops/screen.mjs';

const original = await run({ command: 'demo' });
const alternate = await run({ command: 'demo', fixed: true });
if (!original.findings[0]?.interaction || alternate.full.status !== 'clear') {
  throw new Error('The demonstration no longer shows a verified regression and its fix.');
}
const replay = await createReplay();
const pages = [
  ['index.html', renderHtml(original, { alternate })],
  ['incidents.html', renderIncidents(replay.frames.at(-1).state, { replay })],
];
for (const [file, page] of pages) {
  const output = new URL('../docs/' + file, import.meta.url);
  if (process.argv.includes('--check')) {
    if (readFileSync(output, 'utf8') !== page) throw new Error('Refresh docs/' + file + ' with npm run build:demo.');
  } else {
    writeFileSync(output, page);
  }
}
