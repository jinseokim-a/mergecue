import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemo } from '../src/demo.mjs';
import { exitCode } from '../src/cli.mjs';
import { render, printable } from '../src/output.mjs';
import { renderHtml } from '../src/html.mjs';

const cli = fileURLToPath(new URL('../bin/mergecue.mjs', import.meta.url));
function start(...args) {
  const child = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 60_000,
  });
  assert.ifError(child.error);
  return child;
}
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mergecue-test-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('help, version, usage failures and unsafe arguments have stable exits', () => {
  assert.match(start().stdout, /mergecue check/);
  assert.equal(start('-v').stdout.trim(), JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
  for (const args of [
    ['check'], ['demo', 'unwanted'], ['demo', '--typo'], ['github', 'not-a-repo', '4'],
    ['check', '--fixed'], ['check', '--base', 'HEAD'], ['demo', '--base', 'HEAD'],
    ['demo', '--format', 'xml'], ['demo', '--force'], ['demo', '--html', 'unsafe.js'],
    ['github', 'owner/repo', '12', '12'], ['github', 'owner/repo', '-3'],
  ]) {
    const result = start(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^mergecue: [^\n]+\n$/);
  }
});

test('local candidate checks keep JSON separate from diagnostics and emit nonzero for findings', t => {
  const demo = createDemo();
  t.after(demo.dispose);
  const args = ['check', '--repo', demo.cwd, '--base', demo.base, '--format', 'json'];
  const result = start(...args, ...demo.refs);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '');
  const data = JSON.parse(result.stdout);
  assert.equal(data.findings[0].issue.symbol, 'format');
  assert.equal(data.findings[0].verified, true);
  assert.equal(start(...args, ...demo.refs.slice(0, 2)).status, 0);
  const missing = start(...args, 'unknown');
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');
  assert.doesNotMatch(missing.stderr, /at file:\/\//);
  const hostile = '</script><img src=x onerror=alert(1)>`';
  data.candidates[0].ref = hostile;
  data.findings[0].issue.file = 'a\n' + hostile;
  const html = renderHtml(data);
  assert.ok(!html.includes(hostile));
  assert.equal((html.match(/<\/script>/g) || []).length, 2);
  assert.ok(html.includes('Content-Security-Policy'));
  const markdown = render(data, { format: 'markdown' });
  assert.match(markdown, /## MergeCue/);
  assert.ok(markdown.includes('\\u{a}'));
  assert.equal(printable('\u001b[31m'), '\\u{1b}[31m');
});

test('strict coverage and a failing combination have distinct exit codes', () => {
  const report = { full: { status: 'clear', skippedCount: 1, stats: { files: 1 } } };
  assert.equal(exitCode(report, false), 0);
  assert.equal(exitCode(report, true), 2);
  report.full.skippedCount = 0;
  assert.equal(exitCode(report, true), 0);
  report.full.stats.files = 0;
  assert.equal(exitCode(report, true), 2);
  report.full.status = 'conflict';
  assert.equal(exitCode(report, true), 1);
});

test('HTML reports preserve files by default and never write through a symlink', t => {
  const dir = temporary(t);
  const path = join(dir, 'report.html');
  const alias = join(dir, 'alias.html');
  const demo = createDemo();
  t.after(demo.dispose);
  const args = ['check', '--repo', demo.cwd, '--base', demo.base, demo.refs[0], '--format', 'json'];
  writeFileSync(path, 'keep');
  symlinkSync(path, alias);
  assert.equal(start(...args, '--html', path).status, 2);
  assert.equal(start(...args, '--html', alias, '--force').status, 2);
  assert.equal(readFileSync(path, 'utf8'), 'keep');
  const result = start(...args, '--html', path, '--force');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).full.status, 'clear');
  assert.ok(readFileSync(path, 'utf8').startsWith('<!doctype html>'));
});

test('action writes summary and file outputs even when a regression blocks the queue', t => {
  const temp = temporary(t);
  const demo = createDemo();
  t.after(demo.dispose);
  const script = fileURLToPath(new URL('../scripts/action.mjs', import.meta.url));
  const output = join(temp, 'output');
  const summary = join(temp, 'summary');
  const run = env => spawnSync(process.execPath, [script], { env: {
    PATH: process.env.PATH, GITHUB_REPOSITORY: 'example/demo', GITHUB_WORKSPACE: demo.cwd,
    GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: temp, ...env,
  }, encoding: 'utf8' });
  assert.equal(run({ MC_BASE: 'main', MC_REFS: 'pr/41', MC_PRS: '42' }).status, 2);
  assert.equal(run({ MC_BASE: 'main', MC_REFS: 'pr/41', MC_STRICT: 'maybe' }).status, 2);
  const result = run({ MC_BASE: 'main', MC_REFS: demo.refs.join('\n'), MC_PLAN: 'true' });
  assert.equal(result.status, 1, result.stderr);
  const fields = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.equal(fields.status, 'broken');
  assert.equal(fields.skipped, '0');
  assert.deepEqual(JSON.parse(fields.keep), ['pr/41', 'pr/42']);
  assert.deepEqual(JSON.parse(fields.defer), ['pr/43']);
  assert.equal(fields.optimal, 'true');
  assert.equal(fields.truncated, 'false');
  assert.match(readFileSync(summary, 'utf8'), /Queue alternatives/);
  assert.equal(JSON.parse(readFileSync(fields.report)).findings.length, 1);
  assert.match(readFileSync(fields.html, 'utf8'), /Import rehearsal/);
  assert.match(readFileSync(summary, 'utf8'), /Breaks together/);
});
