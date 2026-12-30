import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, exitCode } from '../src/cli.mjs';
import { renderHtml } from '../src/html.mjs';
import { printable, render } from '../src/output.mjs';

const { MC_PRS = '', MC_REFS = '', MC_BASE = '', MC_STRICT = 'false',
  GITHUB_REPOSITORY, GITHUB_WORKSPACE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, RUNNER_TEMP,
} = process.env;

try {
  const pr = MC_PRS.trim();
  const refs = MC_REFS.trim();
  if (Boolean(pr) === Boolean(refs) || Boolean(refs) !== Boolean(MC_BASE.trim())) {
    throw new Error('Provide pull-requests alone or both base and refs.');
  }
  if (!['true', 'false'].includes(MC_STRICT)) throw new Error('strict must be true or false.');
  const options = pr ?
    { command: 'github', args: [GITHUB_REPOSITORY, ...pr.split(/\s+/)] } :
    { command: 'check', args: refs.split(/\s+/), base: MC_BASE.trim(), repo: GITHUB_WORKSPACE };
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
  appendFileSync(GITHUB_OUTPUT, `status=${status}\nskipped=${skippedCount}\nreport=${json}\nhtml=${html}\n`);
  console.log(`MergeCue: ${status}, ${report.findings.length} new errors, ${skippedCount} skipped. See the job summary.`);
  process.exitCode = exitCode(report, MC_STRICT === 'true');
} catch (error) {
  console.error('MergeCue error — ' + printable(error.message));
  process.exitCode = 2;
}
