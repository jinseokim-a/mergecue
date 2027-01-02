import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { initialState } from './model.mjs';
import { requireCommand } from './adviser.mjs';
import { validateProbe } from './probe.mjs';

export const opsHelp = `MergeCue · Deployment and incident commands

  mergecue deploy --service NAME --env ENV [--ref HEAD --version RELEASE --repo DIR]
  mergecue deploy --service NAME --env ENV --github OWNER/REPO [--limit 10]
  mergecue watch --service NAME --env ENV --url https://example.org/health [--port 0]
  mergecue report --service NAME --env ENV [--html report.html]
  mergecue repair --service NAME --env ENV --incident ID --repo DIR --file src/app.js --ai-command PATH
  mergecue demo --incident [--html incident.html]

All commands except the demo accept --state DIR, --format text|json and --help.
Default state directory is ~/.local/state/mergecue or $XDG_STATE_HOME/mergecue.
Use one service + environment pair per monitored endpoint.

deploy    Record a successful revision (HEAD by default). Version defaults to its SHA.
          Optional --at ISO_UTC and --id ID. GitHub mode reads 1–20 deployments.
watch     GET one health URL. 2xx is healthy. Send X-MergeCue-Version on failures.
          --interval-ms 5000 --timeout-ms 3000 --failures 3 --recoveries 2
          --checks N limits the run. --port 0 starts a loopback-only live report.
          --format json streams one JSON event per line. Ctrl+C stops the watch.
report    Also accepts --format markdown, --html FILE and --force.
repair    Needs an open, version-matched incident and a local deployed commit.
          New edits require --ai-command PATH or MERGECUE_AI_COMMAND. The adapter
          receives the selected source and optional test. Use an absolute path.
          Default verification checks imports. --test FILE runs regression tests
          inside a preloaded Docker image. --branch creates a new local branch.
          To opt in during watch, add --auto-repair --repo DIR --file FILE
          and configure the adapter as above.
          No push, checkout, production write, or automatic incident resolution.
`;

function number(value, name, min, max) {
  if (!/^(?:0|[1-9]\d*)$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return Number(value);
}

function timestamp(value) {
  const at = Date.parse(value);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) || !Number.isSafeInteger(at) ||
      at < 0 || value.slice(0, 19) !== new Date(at).toISOString().slice(0, 19)) {
    throw new Error('Use a valid UTC deployment time such as 2026-12-30T12:00:00Z.');
  }
  return at;
}

const shared = ['service', 'env', 'state'];
const html = ['html', 'force'];
const fix = ['repo', 'file', 'test', 'branch', 'ai-command'];
const flags = {
  demo: ['incident', ...html],
  deploy: [...shared, 'github', 'limit', 'ref', 'repo', 'version', 'at', 'id'],
  watch: [...shared, ...fix, 'auto-repair', 'url', 'interval-ms', 'timeout-ms', 'failures', 'recoveries', 'checks', 'port'],
  report: [...shared, ...html],
  repair: [...shared, ...fix, 'incident'],
};

export function parseOps([command, ...args]) {
  const options = { help: { type: 'boolean', short: 'h' }, format: { type: 'string', default: 'text' } };
  for (const name of flags[command]) {
    const bool = ['force', 'branch', 'auto-repair'].includes(name) || (command === 'demo' && name === 'incident');
    options[name] = { type: bool ? 'boolean' : 'string' };
  }
  const seen = new Set();
  const { values: v, tokens } = parseArgs({ args, options, strict: true, allowPositionals: false, tokens: true });
  if (v.help) return { help: true };
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`Only one --${token.name} is allowed.`);
    seen.add(token.name);
    if (token.value !== undefined && !token.value.trim()) throw new Error(`--${token.name} cannot be empty.`);
  }
  const isReport = command === 'report' || command === 'demo';
  if (v.format !== 'json' && v.format !== 'text' && !(isReport && v.format === 'markdown')) {
    throw new Error('Unsupported format for this command.');
  }
  if (v.force && !v.html) throw new Error('--force requires --html FILE.');
  if (v.html && !/\.html?$/i.test(v.html)) throw new Error('Choose an .html file for --html.');
  const result = { command, format: v.format, html: v.html, force: v.force };
  if (command === 'demo') return result;
  if (!v.service || !v.env) throw new Error('Specify both --service and --env.');
  result.scope = { service: v.service, environment: v.env };
  initialState(result.scope);
  result.directory = v.state ?? join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'mergecue');
  if (command === 'deploy') {
    if (v.github) {
      if (['ref', 'repo', 'version', 'at', 'id'].some(k => seen.has(k))) {
        throw new Error('--github reads deployment metadata and cannot be combined with manual deployment flags.');
      }
      return { ...result, github: v.github, limit: number(v.limit ?? '10', 'limit', 1, 20) };
    }
    if (v.limit !== undefined) throw new Error('--limit requires --github.');
    return { ...result, cwd: v.repo ?? process.cwd(), ref: v.ref ?? 'HEAD', version: v.version,
      at: v.at === undefined ? undefined : timestamp(v.at), id: v.id };
  }
  if (command === 'watch') {
    result.probe = {
      url: v.url,
      intervalMs: number(v['interval-ms'] ?? '5000', 'interval-ms', 100, 3_600_000),
      timeoutMs: number(v['timeout-ms'] ?? '3000', 'timeout-ms', 25, 60_000),
      checks: v.checks === undefined ? Infinity : number(v.checks, 'checks', 1, 1_000_000),
    };
    validateProbe(result.probe);
    result.thresholds = {
      failures: number(v.failures ?? '3', 'failures', 1, 1000),
      recoveries: number(v.recoveries ?? '2', 'recoveries', 1, 1000),
    };
    if (v.port !== undefined) result.port = number(v.port, 'port', 0, 65535);
    if (!v['auto-repair'] && fix.some(k => seen.has(k))) throw new Error('Repair flags require --auto-repair while monitoring.');
  }
  if (command === 'repair' || v['auto-repair']) {
    if (command === 'repair' && !v.incident) throw new Error('Provide --incident ID from a report.');
    if (!v.repo || !v.file) throw new Error('Repair requires an explicit --repo and --file.');
    const adapter = v['ai-command'] ?? process.env.MERGECUE_AI_COMMAND;
    if (command === 'watch' || !v.branch) requireCommand(adapter);
    result.fix = { cwd: v.repo, file: v.file, test: v.test, branch: Boolean(v.branch),
      incidentId: v.incident, command: adapter };
  }
  return result;
}
