import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy, monitor, serviceStore } from '../src/ops/commands.mjs';
import { startDashboard } from '../src/ops/dashboard.mjs';
import { parseOps } from '../src/ops/options.mjs';
import { createLab, exampleEdit } from '../src/ops/replay.mjs';
import { formatState, renderIncidents } from '../src/ops/screen.mjs';
import { initialState } from '../src/ops/model.mjs';

const cli = fileURLToPath(new URL('../bin/mergecue.mjs', import.meta.url));
const scope = { service: 'test-app', environment: 'preview' };
const flags = ['--service', scope.service, '--env', scope.environment];

function local(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-incident-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const run = (command, ...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, command, ...flags, '--state', state, '--format', 'json', ...args], {
      cwd: dir, timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: dir },
    });
    let out = '', err = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stderr.on('data', chunk => err += chunk);
    child.once('error', reject);
    child.once('close', code => resolve({ code, out, err }));
  });
  return { dir, store: serviceStore({ directory: state, scope }), run };
}

async function service(t, listener) {
  const server = createServer(listener);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/health`;
}

test('a released Git revision, real probes, repair, restart and recovery form a single incident', async t => {
  const { run, dir } = local(t);
  const lab = createLab();
  t.after(lab.dispose);
  const recorded = ['--version', 'v2', '--ref', lab.broken, '--repo', lab.cwd];
  assert.equal(JSON.parse((await run('deploy', ...recorded)).out).recorded, 1);
  assert.equal(JSON.parse((await run('deploy', ...recorded)).out).recorded, 0);
  let ok = false;
  const url = await service(t, (req, res) => {
    res.writeHead(ok ? 204 : 503, { 'X-MergeCue-Version': ok ? 'v3' : 'v2' });
    res.end('SENSITIVE_RESPONSE');
  });
  const command = join(dir, 'local-provider');
  const usage = join(dir, 'calls');
  writeFileSync(command, '#!' + process.execPath + '\n' +
    'let raw=""; process.stdin.on("data",c=>raw+=c); process.stdin.on("end",()=>{' +
    'const r=JSON.parse(raw); if(r.context.issues[0].symbol!=="format") process.exit(5);' +
    `require('node:fs').appendFileSync(${JSON.stringify(usage)}, "call");` +
    `console.log(JSON.stringify(${JSON.stringify(exampleEdit)}));});`, { mode: 0o700 });
  const opts = ['--url', url, '--interval-ms', '120', '--failures', '2', '--recoveries', '2'];
  const repair = ['--repo', lab.cwd, '--file', lab.file, '--auto-repair', '--ai-command', command, '--branch'];
  const first = await run('watch', ...opts, '--checks', '4', ...repair);
  assert.equal(first.code, 1, first.err);
  const events = first.out.trim().split('\n').map(line => JSON.parse(line));
  const opened = events.filter(e => e.transition === 'opened');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].attribution.kind, 'version');
  const event = events.find(e => e.type === 'repair');
  assert.equal(event.repair.status, 'applied');
  const blob = ref => execFileSync('git', ['-C', lab.cwd, 'show', ref + ':' + lab.file]);
  assert.deepEqual(blob(event.branch), blob(lab.fixed));
  assert.equal((await run('watch', ...opts, ...repair, '--checks', '1')).code, 1);
  assert.equal(readFileSync(usage, 'utf8'), 'call');
  ok = true;
  const end = await run('watch', ...opts, '--checks', '2');
  assert.equal(end.code, 0, end.err);
  assert.deepEqual(end.out.trim().split('\n').map(s => JSON.parse(s).status), ['recovering', 'healthy']);
  const report = await run('report', '--html', 'incident.html');
  assert.equal(report.code, 0, report.err);
  const result = JSON.parse(report.out);
  assert.equal(result.incidents.length, 1);
  assert.equal(result.repairs.length, 1);
  assert.equal(result.incidents[0].failures, 5);
  assert.ok(result.incidents[0].resolvedAt > result.incidents[0].openedAt);
  assert.equal(result.deployments.length, 1);
  const html = readFileSync(join(dir, 'incident.html'), 'utf8');
  assert.ok(html.includes('Content-Security-Policy'));
  assert.doesNotMatch(html + report.out, /SENSITIVE_RESPONSE|formatCents|127\.0\.0\.1|diff --git/);
  assert.equal((await run('report', '--html', 'incident.html')).code, 2);
  assert.equal((await run('report', '--html', 'incident.html', '--force')).code, 0);
});

test('late deployment history enables a single repair on the next failing reading', async t => {
  const { store } = local(t);
  const lab = createLab();
  t.after(lab.dispose);
  const url = await service(t, (req, res) => {
    res.writeHead(503, { 'X-MergeCue-Version': 'v2' });
    res.end();
  });
  const options = { scope, probe: { url, checks: 1, intervalMs: 110 }, thresholds: { failures: 1 },
    fix: { cwd: lab.cwd, file: lab.file } };
  const calls = [];
  const events = [];
  const callbacks = { emit: e => events.push(e), repair: async input => {
    calls.push(input.incidentId);
    return { repair: { status: 'verified' } };
  } };
  assert.equal(await monitor(store, options, callbacks), 1);
  assert.equal(events.at(-1).type, 'repair-skipped');
  assert.equal(calls.length, 0);
  await deploy(store, { cwd: lab.cwd, scope, ref: lab.broken, version: 'v2', at: Date.now() - 10_000 });
  await monitor(store, { ...options, probe: { ...options.probe, checks: 3 } }, callbacks);
  assert.deepEqual(calls, [store.read().incidents[0].id]);
});

test('loopback dashboard serves scoped reads and rejects other hosts, origins and methods', async t => {
  const { store } = local(t);
  const session = await startDashboard(store, 0);
  t.after(() => session.close());
  const url = session.url;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\/$/);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(await page.text(), /connect-src 'self'/);
  const endpoint = url + 'state.json';
  assert.deepEqual(await (await fetch(endpoint)).json(), store.read());
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 404);
  assert.equal((await fetch(endpoint, { headers: { origin: 'https://other.invalid' } })).status, 404);
  assert.equal((await fetch(new URL('/', url))).status, 404);
  const { get } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    get(endpoint, { headers: { Host: 'wrong.invalid' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status, 404);
});

test('the CLI rejects ambiguous targets and repair options before state or network I/O', () => {
  const target = ['watch', ...flags, '--url', 'https://example.invalid/health'];
  for (const argv of [
    ['deploy', ...flags, '--github', 'x/y', '--version', 'v1'], ['deploy', ...flags, '--limit', '5'],
    ['deploy', ...flags, '--at', '2026-02-30T12:00:00Z'], ['deploy', '--service', 'x'],
    ['report', ...flags, '--force'], ['report', ...flags, '--html', 'x.txt'],
    [...target, '--branch'], [...target, '--failures', '0'], [...target, '--checks', '2.1'],
    [...target, '--port', '65536'], [...target, '--auto-repair'], [...target, '--service', 'second'],
    ['watch', ...flags, '--url', 'https://example.invalid/?token=hidden'],
    ['repair', ...flags, '--repo', '.', '--file', 'file.js'], ['repair', ...flags, '--incident', 'xx'],
  ]) assert.throws(() => parseOps(argv), Error, argv.join(' '));
  assert.equal(parseOps([...target, '--port', '0']).port, 0);
  assert.equal(parseOps(['deploy', ...flags, '--at', '2026-02-28T12:00:00Z']).at, Date.parse('2026-02-28T12:00:00Z'));
});

test('report strings remain data, including branch-like markup and Markdown fences', () => {
  const state = initialState({ service: '</script><b>`invoices`</b>', environment: 'test' });
  const html = renderIncidents(state);
  assert.equal(html.includes(state.service), false);
  assert.match(html, /connect-src 'none'/);
  assert.ok(formatState(state, 'markdown').includes('`` ' + state.service + ' ``'));
  assert.deepEqual(JSON.parse(formatState(state, 'json')), state);
});

test('new repairs require a trusted adapter, with the explicit flag taking precedence', t => {
  const previous = process.env.MERGECUE_AI_COMMAND;
  t.after(() => {
    if (previous === undefined) delete process.env.MERGECUE_AI_COMMAND;
    else process.env.MERGECUE_AI_COMMAND = previous;
  });
  delete process.env.MERGECUE_AI_COMMAND;
  const fields = ['--service', 'site', '--env', 'qa', '--repo', '.', '--file', 'src/a.js'];
  const manual = ['repair', ...fields, '--incident', 'sample'];
  const automatic = ['watch', ...fields, '--url', 'http://127.0.0.1:8080/', '--auto-repair'];
  assert.equal(parseOps([...manual, '--branch']).fix.command, undefined);
  for (const argv of [manual, automatic]) {
    delete process.env.MERGECUE_AI_COMMAND;
    assert.throws(() => parseOps(argv), /requires --ai-command/);
    process.env.MERGECUE_AI_COMMAND = './untrusted';
    assert.throws(() => parseOps(argv), /absolute path/);
    process.env.MERGECUE_AI_COMMAND = '/opt/bin/adapter';
    assert.equal(parseOps(argv).fix.command, '/opt/bin/adapter');
    assert.equal(parseOps([...argv, '--ai-command', '/opt/bin/other']).fix.command, '/opt/bin/other');
  }
});
