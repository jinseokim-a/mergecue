import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, parse, exitCode } from '../src/cli.mjs';
import { renderHtml } from '../src/html.mjs';
import { printable, render } from '../src/output.mjs';

const { MC_PRS = '', MC_REFS = '', MC_BASE = '', MC_LIMIT = '', MC_PLAN = 'false', MC_STRICT = 'false',
  GITHUB_REPOSITORY, GITHUB_WORKSPACE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, RUNNER_TEMP,
} = process.env;

function readOptions() {
  const pr = MC_PRS.trim();
  const refs = MC_REFS.trim();
  if (Boolean(pr) === Boolean(refs)) throw new Error('Choose either pull-requests or refs.');
  const argv = [pr ? 'github' : 'check'];
  for (const [key, value] of [['strict', MC_STRICT], ['plan', MC_PLAN]]) {
    if (!['true', 'false'].includes(value)) throw new Error(`${key} must be true or false.`);
    if (value === 'true') argv.push('--' + key);
  }
  if (MC_BASE.trim()) argv.push('--base=' + MC_BASE.trim());
  if (MC_LIMIT.trim()) argv.push('--limit=' + MC_LIMIT.trim());
  // Untrusted PR numbers and local refs are always positional arguments.
  if (pr === 'open') argv.push('--open', '--', GITHUB_REPOSITORY);
  else if (pr) argv.push('--', GITHUB_REPOSITORY, ...pr.split(/\s+/));
  else argv.push('--repo=' + GITHUB_WORKSPACE, '--', ...refs.split(/\s+/));
  return parse(argv);
}

try {
  const options = readOptions();
  const report = await run(options);
  const folder = mkdtempSync(join(RUNNER_TEMP, 'mergecue-report-'));
  const json = join(folder, 'report.json');
  const html = join(folder, 'report.html');
  writeFileSync(json, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(html, renderHtml(report, { repository: GITHUB_REPOSITORY }), { mode: 0o600 });
  const { status, skippedCount } = report.full;
  const summary = render(report, { format: 'markdown' });
  appendFileSync(GITHUB_STEP_SUMMARY, Buffer.byteLength(summary) > 900_000
    ? `## MergeCue — ${status}\n\nLarge report. Use the JSON or HTML step output for details.\n` : summary);
  const first = report.plan?.options[0];
  const output = {
    status, skipped: skippedCount, report: json, html,
    keep: JSON.stringify(first?.keep ?? []), defer: JSON.stringify(first?.defer ?? []),
    optimal: report.plan?.optimal ?? '', truncated: report.selection?.truncated ?? false,
  };
  appendFileSync(GITHUB_OUTPUT, Object.entries(output).map(([key, value]) => `${key}=${value}\n`).join(''));
  console.log(`MergeCue: ${status}, ${report.findings.length} new errors, ${skippedCount} skipped. See the job summary.`);
  process.exitCode = exitCode(report, options.strict);
} catch (error) {
  console.error('MergeCue error — ' + printable(error.message));
  process.exitCode = 2;
}
