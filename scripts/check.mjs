import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAnalyzer } from '../src/graph.mjs';

const files = ['bin', 'src', 'scripts', 'test'].flatMap(dir =>
  readdirSync(dir, { recursive: true }).filter(file => /\.m?js$/.test(file)).map(file => dir + '/' + file));
const sources = new Map();
for (const file of files.sort()) {
  const source = readFileSync(file, 'utf8');
  if (/[\u202A-\u202E\u2066-\u2069]/u.test(source)) throw new Error(`Unexpected direction control in ${file}`);
  execFileSync(process.execPath, ['--check', resolve(file)], { stdio: 'inherit' });
  sources.set(file, source);
}
const { issues, skipped } = createAnalyzer()(sources);
const invalid = skipped.filter(s => !['external', 'dynamic-import'].includes(s.reason));
if (issues.length || invalid.length) throw new Error(JSON.stringify({ issues, invalid }, null, 2));
console.log(`Checked syntax and internal imports for ${files.length} modules.`);
