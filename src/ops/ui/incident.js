'use strict';

const el = id => document.getElementById(id);
const { state: saved, replay, live } = JSON.parse(el('payload').textContent);
let frame = 1;
let selectedId = '';
let state = replay ? replay.frames[frame].state : saved;
const title = { unknown: 'Waiting for checks', healthy: 'Service healthy', degraded: 'Health check failed',
  incident: 'Incident open', recovering: 'Recovery in progress' };
const stageActions = ['See the incident', 'Inspect the fix', 'Check recovery', 'Replay from start'];
const replayCaptions = [
  'The service is responding normally.',
  'Three failed checks identify version v1.4.1.',
  'The import passes. Recovery is unconfirmed.',
  'Two healthy checks confirmed recovery.',
];
const repairNames = { pending: 'Verifying', applied: 'Local branch created', verified: 'Patch verified', failed: 'Verification stopped' };
const timestamp = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const time = ms => timestamp(ms).slice(11);
const elapsed = ms => ms < 1000 ? ms + ' ms' : ms < 60000 ? Math.floor(ms / 1000) + ' s'
  : ms < 3600000 ? Math.floor(ms / 60000) + ' min' : (ms / 3600000).toFixed(1) + ' h';
function node(tag, text, className) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (className) n.className = className;
  return n;
}
function field(label, value) {
  const item = node('div');
  item.append(node('dt', label), node('dd', value));
  return item;
}
function row(values, marked = false) {
  const item = node('div', undefined, 'ops-row');
  item.dataset.marked = String(marked);
  item.append(...values);
  return item;
}
function when(ms) {
  const n = node('time', timestamp(ms));
  n.dateTime = new Date(ms).toISOString();
  return n;
}

function health() {
  const { samples, status } = state;
  const last = samples.at(-1);
  const failures = samples.filter(s => !s.ok).length;
  const recovered = status === 'healthy' && state.incidents.length;
  const inspectingFix = Boolean(replay && frame === 2);
  el('health-view').inert = inspectingFix;
  el('patch-preview').inert = !inspectingFix;
  const signal = document.querySelector('.signal');
  signal.setAttribute('aria-labelledby', inspectingFix ? 'patch-title' : 'signal-title');
  el('headline').textContent = inspectingFix ? 'Patch verified' : recovered ? 'Service recovered' : title[status];
  const subtitle = {
    unknown: 'Start a watch to collect health checks for this service.',
    healthy: recovered ? 'Healthy responses closed the incident. The original deployment match is preserved.' :
      'The latest probe passed. New failed checks will appear here.',
    degraded: 'The last probe failed. Waiting for the configured number of consecutive failures.',
    incident: 'Consecutive checks failed. Review the deployment match and verification status below.',
    recovering: 'The service responded successfully. More consecutive passes are required to close the incident.',
  };
  el('explanation').textContent = replay ? replayCaptions[frame] : subtitle[status];
  el('check-count').textContent = samples.length + (samples.length === 1 ? ' sample' : ' samples');
  el('signal-meta').replaceChildren(node('span', last
    ? (last.status ? 'HTTP ' + last.status : last.error === 'network' ? 'Network error' : 'Timed out') + ' · ' + last.latencyMs + ' ms'
    : 'No samples'), node('span', failures + ' failed'));
  signal.dataset.failing = String(last && !last.ok);
  el('axis').replaceChildren(...(last ? [node('span', time(samples[0].at)), node('span', time(last.at))] : []));
  const chart = el('chart');
  chart.replaceChildren();
  chart.toggleAttribute('hidden', !last);
  chart.setAttribute('aria-label', `${samples.length} recent health checks in order. ${failures} failed. See individual checks for exact readings.`);
  const add = (type, attrs) => {
    const child = document.createElementNS('http://www.w3.org/2000/svg', type);
    for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, value);
    chart.append(child);
    return child;
  };
  for (const y of [10, 75, 140]) add('path', { d: 'M0 ' + y + 'H600', class: 'guide' });
  const max = Math.max(1, ...samples.map(s => s.latencyMs));
  const step = 600 / Math.max(samples.length, 9);
  const readings = [];
  for (const [i, s] of samples.entries()) {
    const h = Math.max(10, 130 * s.latencyMs / max);
    const x = (i + 0.5) * step;
    const width = Math.min(44, step * 0.72);
    const marker = add('rect', { x: x - width / 2, y: 140 - h, width, height: h,
      rx: Math.min(5, width / 3), class: s.ok ? 'ok' : 'error' });
    const tooltip = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    tooltip.textContent = `${time(s.at)} · ${s.status ?? s.error} · ${s.latencyMs} ms`;
    marker.append(tooltip);
    if (!s.ok) {
      const y = 140 - h / 2;
      const a = Math.min(width / 4, h / 4, 6);
      add('path', { d: `M${x - a} ${y - a}l${a * 2} ${a * 2}M${x + a} ${y - a}l${-2 * a} ${a * 2}`, class: 'failure-mark' });
    }
    readings.push(row([when(s.at), node('strong', (s.ok ? '✓ ' : '× ') + (s.status ?? s.error)),
      node('span', s.latencyMs + ' ms'), node('code', s.version ?? 'No version')], !s.ok));
  }
  el('samples').replaceChildren(...(readings.length ? readings.reverse() : [node('p', 'No checks recorded.')]));
}

function inspectIncident() {
  const incident = state.incidents.find(i => i.id === selectedId) ?? state.incidents.at(-1);
  const match = incident?.attribution;
  const deployment = state.deployments.find(d => d.id === match?.deploymentId);
  const detail = el('incident-detail');
  detail.replaceChildren();
  if (incident) {
    const end = incident.resolvedAt;
    detail.append(node('p', incident.id),
      node('p', 'First failure ' + timestamp(incident.startedAt) + ' · Opened ' + timestamp(incident.openedAt)),
      node('p', (end === null ? 'Open' : 'Resolved ' + timestamp(end) + ' after ' + elapsed(end - incident.startedAt)) +
        ' · ' + incident.failures + ' failed checks'));
  } else detail.append(node('p', 'No incidents recorded.'));
  const evidence = el('evidence');
  evidence.replaceChildren();
  const last = state.samples.at(-1);
  const latest = state.deployments.at(-1);
  const baseline = !incident && state.status === 'healthy' && latest && latest.at <= last.at &&
    (last.version === latest.version || last.version === latest.sha);
  const release = baseline ? latest : deployment;
  if (release) {
    const caption = baseline ? 'Last release' : match.kind === 'version' ? 'Version match' : 'Timing only';
    const table = node('dl');
    table.append(field('Environment', state.environment),
      field('Probe version', baseline ? last.version : incident.version ?? 'Unavailable'),
      field('Commit', release.sha.slice(0, 12)),
      baseline ? field('Before check', elapsed(last.at - release.at)) : field('Before failure', elapsed(match.ageMs)));
    evidence.append(node('p', release.version, 'key-value'), node('p', caption + ' · ' + timestamp(release.at)), table);
    if (match?.kind === 'recent') evidence.append(node('p', 'Timing alone cannot authorize a repair.'));
  } else {
    evidence.append(node('p', incident ? 'No reliable match' : 'No incident to match', 'key-value'),
      node('p', match?.reason ?? 'Record releases and return a version header on failed health checks.'));
  }
  const deployments = state.deployments.toReversed().map(d => {
    const marked = d.id === deployment?.id;
    const commit = node('code', d.sha.slice(0, 12));
    commit.title = d.sha;
    return row([when(d.at), node('strong', d.version), commit, node('span', marked ? '↳ Candidate' :
      d.source === 'github' ? 'GitHub' : 'Recorded')], marked);
  });
  el('releases').replaceChildren(...(deployments.length ? deployments : [node('p', 'Use mergecue deploy to record a successful release.')]));
  const fixes = state.repairs.filter(r => r.incidentId === incident?.id).reverse();
  const target = el('repairs');
  target.replaceChildren();
  const latestFix = fixes[0];
  const status = el('repair-status');
  status.textContent = latestFix ? repairNames[latestFix.status] : 'No patch';
  status.dataset.failed = String(latestFix?.status === 'failed');
  if (!latestFix) {
    const eligible = match?.kind === 'version' && incident.resolvedAt === null && state.status === 'incident';
    target.append(node('p', eligible ? (replay ? 'Open the recorded fix to see how the failing import was checked.' :
      'An exact version matched. Choose a source file with mergecue repair to check a proposed fix.') :
      'A repair requires an active failure and an exact version match.'));
  }
  for (const fix of fixes) {
    const item = node('article');
    item.append(node('p', timestamp(fix.at) + ' · ' + (replay ? 'Recorded example' : fix.model) + ' · ' + repairNames[fix.status]),
      node('p', fix.file), node('p', fix.reason));
    if (fix.status === 'failed') {
      item.append(node('p', 'Check the failing test or import and the selected file. Retry mergecue repair once the cause is understood.'));
    }
    if (fix.status === 'applied') item.append(node('p', 'Branch  mergecue/' + fix.id));
    if (!replay) item.append(node('p', 'Repair ID  ' + fix.id));
    target.append(item);
  }
}

function render() {
  el('scope').textContent = state.service + ' / ' + state.environment;
  const picker = el('incident-choice');
  el('choose').hidden = state.incidents.length < 2;
  if (!state.incidents.some(i => i.id === selectedId)) selectedId = '';
  const choices = state.incidents.map(i => i.id + (i.resolvedAt === null ? ' open' : ' closed')).join('|');
  if (picker.dataset.version !== choices) {
    picker.dataset.version = choices;
    picker.replaceChildren(...state.incidents.toReversed().map(i => {
      const option = node('option', timestamp(i.startedAt) + (i.resolvedAt === null ? ' · open' : ' · closed'));
      option.value = i.id;
      return option;
    }));
  }
  picker.value = selectedId || state.incidents.at(-1)?.id || '';
  health();
  inspectIncident();
}
el('incident-choice').addEventListener('change', e => {
  selectedId = e.target.value;
  inspectIncident();
});

function jump(index) {
  const switchingView = (frame === 2) !== (index === 2);
  frame = index;
  state = replay.frames[frame].state;
  selectedId = '';
  [...el('chapters').children].forEach((button, i) => {
    button.setAttribute('aria-pressed', String(i === frame));
    button.firstChild.textContent = i === frame ? '✓' : String(i + 1);
  });
  el('next').textContent = stageActions[frame] + ' →';
  render();
  if (switchingView) {
    const panel = frame === 2 ? el('patch-preview') : el('health-view');
    for (const animation of panel.getAnimations()) animation.cancel();
    panel.animate([{ opacity: 0.75 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
  }
}
el('save').addEventListener('click', () => {
  const link = node('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2) + '\n'], { type: 'application/json' }));
  link.href = url;
  link.download = 'mergecue-incident.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const connection = el('connection');
if (replay) {
  connection.textContent = 'Offline replay';
  const diff = node('div', undefined, 'diff');
  diff.append(node('code', '− ' + replay.edit.before), node('code', '+ ' + replay.edit.after));
  el('patch-content').append(node('code', replay.frames[2].state.repairs[0].file), diff,
    node('p', 'The alias keeps the original name used by the invoice.'));
  el('patch-preview').hidden = false;
  el('playback').hidden = el('next').hidden = false;
  for (const [i, chapter] of replay.frames.entries()) {
    const button = node('button');
    button.type = 'button';
    button.append(node('span', String(i + 1), 'step-number'), node('span', chapter.label));
    button.addEventListener('click', () => jump(i));
    el('chapters').append(button);
  }
  el('next').addEventListener('click', () => jump((frame + 1) % replay.frames.length));
  jump(frame);
} else {
  connection.textContent = live ? 'Connecting' : 'Saved report';
  render();
}

if (live) {
  let previous = JSON.stringify(state);
  async function refresh() {
    try {
      const res = await fetch('state.json', { cache: 'no-store', signal: AbortSignal.timeout(4000), redirect: 'error' });
      if (!res.ok) throw new Error('Unavailable');
      const next = await res.json();
      const key = JSON.stringify(next);
      if (key !== previous) {
        state = next;
        render();
        previous = key;
      }
      connection.textContent = 'Live · ' + time(Date.now());
      connection.dataset.offline = 'false';
    } catch {
      connection.textContent = 'Disconnected · showing last snapshot';
      connection.dataset.offline = 'true';
    } finally { setTimeout(refresh, 1000); }
  }
  refresh();
}
