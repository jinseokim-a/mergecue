import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { descriptions, fixLine } from './demo.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const asset = file => readFileSync(new URL(`./ui/${file}`, import.meta.url), 'utf8');
const hash = text => createHash('sha256').update(text).digest('base64');

// Reports are untrusted data, even on file://. Keep all refs, paths and import
// names outside executable code and allow only the bundled script and CSS.
export function renderHtml(report, { alternate = null, fixed = false, repository = null } = {}) {
  const script = asset('report.js').replaceAll('\r\n', '\n');
  const style = asset('report.css').replaceAll('\r\n', '\n');
  const data = JSON.stringify({
    report, alternate, fixed, repository, version,
    demo: alternate ? { descriptions, fixLine } : null,
  }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const values = { script, style, data, jsHash: hash(script), cssHash: hash(style) };
  return asset('report.html').replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
}
