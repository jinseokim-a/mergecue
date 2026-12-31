import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { printable } from '../output.mjs';
import { validateState } from './model.mjs';

const asset = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const digest = text => createHash('sha256').update(text).digest('base64');
const iso = t => new Date(t).toISOString();

export function renderIncidents(state, { replay = null, live = false } = {}) {
  validateState(state);
  const style = asset('../ui/report.css') + '\n' + asset('./ui/incident.css');
  const script = asset('./ui/incident.js');
  const data = JSON.stringify({ state, replay, live })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const values = { style, script, data, cssHash: digest(style), jsHash: digest(script),
    connect: live ? "'self'" : "'none'" };
  return asset('./ui/incident.html').replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
}

export function formatState(state, format = 'text', { replay = null } = {}) {
  validateState(state);
  if (format === 'json') return JSON.stringify(replay ? { mode: 'replay', ...replay } : state, null, 2) + '\n';
  const md = format === 'markdown';
  const show = value => {
    const text = printable(value);
    if (!md) return text;
    const n = (text.match(/\x60+/g) ?? []).reduce((max, match) => Math.max(max, match.length), 0);
    const fence = '\x60'.repeat(n + 1);
    return fence + ' ' + text + ' ' + fence;
  };
  const lines = [`${md ? '## ' : ''}MergeCue · ${show(state.service)} / ${show(state.environment)} · ${state.status.toUpperCase()}`];
  if (replay) lines.push('', 'Offline example · simulated observations and a recorded edit checked against the example Git history.');
  const last = state.samples.at(-1);
  lines.push('', last ? `Last probe  ${iso(last.at)}  ${last.status ?? last.error}  ${last.latencyMs}ms` : 'No probes yet. Start a watch.');
  const section = title => lines.push('', (md ? '### ' : '') + title, '');
  section('Incidents');
  if (!state.incidents.length) lines.push('No incidents recorded.');
  for (const i of state.incidents.toReversed()) {
    const d = state.deployments.find(item => item.id === i.attribution.deploymentId);
    lines.push(`- ${show(i.id)}  ${iso(i.startedAt)}  ${i.resolvedAt === null ? 'OPEN' : 'Resolved ' + iso(i.resolvedAt)}`,
      `  - ${i.failures} failed probes · ${show(i.attribution.reason)}`);
    if (d) lines.push(`  - Candidate ${show(d.id)}  ${show(d.version)}  ${show(d.sha.slice(0, 12))}  ${i.attribution.ageMs}ms before failure`);
  }
  section('Deployments');
  if (!state.deployments.length) lines.push('No releases recorded. Use mergecue deploy.');
  for (const d of state.deployments.toReversed()) {
    lines.push(`- ${iso(d.at)}  ${show(d.version)}  ${show(d.sha.slice(0, 12))}  ${show(d.id)}  ${d.source}`);
  }
  section('Repairs');
  if (!state.repairs.length) lines.push('No repairs recorded.');
  for (const r of state.repairs.toReversed()) {
    lines.push(`- ${r.status.toUpperCase()}  ${show(r.id)}  ${show(r.file)}  ${show(r.incidentId)}  ${show(r.model)}`,
      `  - ${show(r.reason)}`);
    if (r.status === 'applied') lines.push(`  - Local branch ${show('mergecue/' + r.id)}`);
  }
  return lines.join('\n') + '\n';
}
