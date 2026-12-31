// The demo uses deterministic fictional events and an edit previously
// generated for this fixture. The analyzer rechecks the edit on every run.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialState, observe, recordDeployment, recordRepair, validateState } from './model.mjs';
import { openRepository } from '../git.mjs';
import { verifyEdit } from './verify.mjs';

export const exampleEdit = {
  before: "import { format } from './money.mjs';",
  after: "import { formatCents as format } from './money.mjs';",
};

export function createLab() {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-lab-'));
  const dispose = () => rmSync(cwd, { recursive: true, force: true });
  const env = {
    PATH: process.env.PATH, HOME: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'MergeCue Demo', GIT_AUTHOR_EMAIL: 'lab@example.invalid',
    GIT_COMMITTER_NAME: 'MergeCue Demo', GIT_COMMITTER_EMAIL: 'lab@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, stdio: 'pipe', encoding: 'utf8',
  }).trim();
  const file = 'src/invoice.mjs';
  const commit = version => {
    git('add', '--', 'src');
    git('commit', '-q', '-m', version);
    return git('rev-parse', 'HEAD');
  };
  const invoice = line => writeFileSync(join(cwd, file), line + '\nexport const total = cents => format(cents);\n');
  const money = name => writeFileSync(join(cwd, 'src/money.mjs'), `export const ${name} = cents => (cents / 100).toFixed(2);\n`);
  try {
    git('init', '-q', '--template=', '--initial-branch=main', '--object-format=sha1');
    mkdirSync(join(cwd, 'src'));
    money('format');
    invoice(exampleEdit.before);
    const healthy = commit('v1.4.0');
    money('formatCents');
    const broken = commit('v1.4.1');
    invoice(exampleEdit.after);
    const fixed = commit('v1.4.2');
    return { cwd, file, healthy, broken, fixed, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function createReplay() {
  const fixture = createLab();
  try {
    const scope = { service: 'invoices', environment: 'production' };
    const start = Date.parse('2026-12-30T09:00:00Z');
    const frames = [];
    let state = initialState(scope);
    const deploy = (seconds, version, sha) => {
      state = recordDeployment(state, { ...scope, id: 'release-' + version, version, sha, at: start + seconds * 1000, source: 'manual' });
    };
    const ping = (seconds, status, version, latencyMs) => {
      const ok = status === 200;
      state = observe(state, { at: start + seconds * 1000, status, ok, latencyMs, version, error: ok ? null : 'http' }).state;
    };
    const frame = label => frames.push({ label, state: validateState(state) });
    deploy(0, 'v1.4.0', fixture.healthy);
    for (const i of [0, 1, 2, 3, 4, 5]) ping(240 + i * 10, 200, 'v1.4.0', [39, 55, 42, 46, 50, 38][i]);
    frame('Healthy');
    deploy(300, 'v1.4.1', fixture.broken);
    ping(310, 503, 'v1.4.1', 183);
    ping(320, 503, 'v1.4.1', 252);
    ping(330, 503, 'v1.4.1', 211);
    frame('Incident');
    const repo = openRepository(fixture.cwd);
    try {
      const edit = await verifyEdit({
        files: repo.sources(fixture.broken), file: fixture.file, propose: () => exampleEdit,
      });
      if (repo.sources(fixture.fixed).get(fixture.file) !== edit.after) throw new Error('Replay fix did not match its commit.');
      state = recordRepair(state, {
        id: 'fix-demo', at: start + 350_000, incidentId: state.incidents[0].id,
        deploymentId: 'release-v1.4.1', status: 'verified', model: 'example-replay', file: fixture.file, reason: edit.reason,
      });
    } finally { repo.dispose(); }
    frame('Verified patch');
    deploy(360, 'v1.4.2', fixture.fixed);
    ping(370, 200, 'v1.4.2', 49);
    ping(380, 200, 'v1.4.2', 41);
    frame('Recovered');
    return { frames, edit: exampleEdit };
  } finally { fixture.dispose(); }
}
