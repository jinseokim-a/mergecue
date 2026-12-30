import { parseArgs } from 'node:util';
import { lstatSync, readFileSync, writeFileSync, renameSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDemo } from './demo.mjs';
import { render, printable } from './output.mjs';

const help = `MergeCue · Find pull requests that break imports together

  mergecue demo [--fixed]                    Rehearse three sample PRs offline
  mergecue check --base REF REF...           Use committed refs from a local Git repository
  mergecue github OWNER/REPO NUMBER...       Rehearse selected GitHub PRs in order
  mergecue github OWNER/REPO --open           Find the oldest open, non-draft PRs

Options
  --base REF               Required for check, optional target branch for --open
  --repo DIR               Local repository for check (default: current directory)
  --limit N                Select 1–20 PRs with --open (default: 4)
  --plan                   Show tested alternatives that defer the fewest changes found
  --format FORMAT          text, markdown or json (default: text)
  --html FILE              Write a standalone interactive HTML report
  --force                  Replace an existing HTML report
  --strict                 Return 2 for skipped checks or no supported files
  --version, -v            Print version
  --help, -h               Show this guide

Use 1–20 distinct candidates in merge order. The GitHub command downloads Git
history. Set MERGECUE_GITHUB_TOKEN only for authenticated access to GitHub.com.
Exit 0 for a clear check or the expected demo, 1 for new findings or a Git
conflict, 2 for input, operational or strict coverage errors.
`;

export function parse(argv) {
  const { values, positionals: [command, ...args] } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      format: { type: 'string', default: 'text' }, html: { type: 'string' },
      fixed: { type: 'boolean' }, force: { type: 'boolean' }, strict: { type: 'boolean' },
      base: { type: 'string' }, repo: { type: 'string' },
      open: { type: 'boolean' }, limit: { type: 'string' }, plan: { type: 'boolean' },
    },
  });
  if (values.help || !argv.length) return { help: true };
  if (values.version) return { version: true };
  if (!['demo', 'check', 'github'].includes(command)) throw new Error('Expected demo, check or github. See --help.');
  if (!['text', 'json', 'markdown'].includes(values.format)) throw new Error('Expected --format text, markdown or json.');
  if (command === 'demo' && args.length) throw new Error('demo does not accept positional arguments.');
  if (command !== 'demo' && values.fixed) throw new Error('--fixed only applies to demo.');
  if (command !== 'check' && values.repo !== undefined) throw new Error('--repo only applies to check.');
  if (command !== 'check' && !values.open && values.base !== undefined) {
    throw new Error('--base requires check or github --open.');
  }
  if (command === 'check' && (!values.base || !args.length)) throw new Error('Use check --base REF REF...');
  if (values.open) {
    if (command !== 'github' || args.length !== 1) {
      throw new Error('Use github OWNER/REPO --open without explicit PR numbers.');
    }
    if (values.limit !== undefined && !/^(?:[1-9]|1[0-9]|20)$/.test(values.limit)) {
      throw new Error('--limit must be an integer from 1 to 20.');
    }
    if (values.base === '') throw new Error('Choose a nonempty branch for --base.');
    values.limit = Number(values.limit ?? 4);
  } else {
    if (values.limit !== undefined) throw new Error('--limit requires github --open.');
    if (command === 'github' && args.length < 2) throw new Error('Use github OWNER/REPO NUMBER... or --open.');
  }
  if (values.force && !values.html) throw new Error('--force requires --html FILE.');
  if (values.html !== undefined && !/\.html?$/i.test(values.html)) throw new Error('Choose an .html file for --html.');
  return { command, args, ...values };
}

function writeHtml(target, html, force) {
  const path = resolve(target);
  if (!force) {
    try { writeFileSync(path, html, { flag: 'wx', mode: 0o600 }); }
    catch (err) {
      if (err.code === 'EEXIST') throw new Error(`${target} already exists. Use --force to replace the report.`);
      throw err;
    }
    return;
  }
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current && !current.isFile()) throw new Error('Refusing to replace a non-regular file.');
  const scratch = mkdtempSync(join(dirname(path), '.mergecue-'));
  try {
    const temporary = join(scratch, 'report.html');
    writeFileSync(temporary, html, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function getInput(options) {
  const { command, args, repo, base, fixed } = options;
  if (command === 'check') return { cwd: repo ?? process.cwd(), base, refs: args };
  if (command === 'demo') return createDemo({ fixed });
  return githubInput(options, await import('./github.mjs'));
}

// Keep discovery and download separate. The GitHub adapter rechecks each head
// and base commit, while this extra check catches an entire queue retargeted
// to a different branch between listing and download.
export async function githubInput({ args: [repository, ...numbers], base, open, limit = 4 }, adapter) {
  if (!open) return adapter.fetchPullRequests(repository, numbers.map(n => n.replace(/^#/, '')));
  const selection = await adapter.discoverPullRequests(repository, { base, limit });
  if (!selection.numbers.length) {
    const hint = selection.truncated ? ' Try specific PR numbers to check later pages.' : '';
    throw new Error('No open non-draft PRs found for ' + selection.base + '.' + hint);
  }
  const input = await adapter.fetchPullRequests(repository, selection.numbers, { target: selection.base });
  if (input.baseBranch !== selection.base) {
    input.dispose();
    throw new Error('The target branch changed after PR selection. Retry the analysis.');
  }
  return { ...input, selection: { mode: 'open', limit, truncated: selection.truncated } };
}

export async function run(options) {
  const [{ openRepository }, { createAnalyzer }, { rehearse }] = await Promise.all([
    import('./git.mjs'), import('./graph.mjs'), import('./rehearse.mjs'),
  ]);
  const input = await getInput(options);
  try {
    const repo = openRepository(input.cwd);
    try {
      const result = rehearse({
        repo, analyze: createAnalyzer(), base: input.base, refs: input.refs,
        plan: options.command === 'demo' || Boolean(options.plan), strict: Boolean(options.strict),
      });
      if (result.plan && options.strict) result.plan.strict = true;
      if (input.selection) result.selection = input.selection;
      if (input.baseBranch) {
        result.base.ref = input.baseBranch;
        result.repository = options.args[0];
      }
      return result;
    } finally {
      repo.dispose();
    }
  } finally {
    input.dispose?.();
  }
}

export async function main(argv) {
  const options = parse(argv);
  if (options.help) { process.stdout.write(help); return 0; }
  if (options.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(pkg.version + '\n');
    return 0;
  }
  const report = await run(options);
  const demo = options.command === 'demo';
  if (options.html) {
    const { renderHtml } = await import('./html.mjs');
    const alternate = demo ? await run({ ...options, fixed: !options.fixed }) : null;
    const html = renderHtml(report, { alternate, fixed: Boolean(options.fixed), repository: options.command === 'github' ? options.args[0] : null });
    writeHtml(options.html, html, options.force);
    process.stderr.write(`Saved ${printable(options.html)}\n`);
  }
  process.stdout.write(render(report, { format: options.format, demo, fixed: options.fixed }));
  if (demo) {
    const expected = options.fixed ? report.full.status === 'clear'
      : report.findings.some(f => f.verified && f.interaction && f.refs.length === 3 && f.issue.kind === 'ambiguous-export');
    if (!expected) throw new Error('The sample did not produce the expected result.');
    return 0;
  }
  return exitCode(report, options.strict);
}

export function exitCode(report, strict) {
  if (report.full.status !== 'clear') return 1;
  if (strict && (report.full.skippedCount || !report.full.stats.files)) return 2;
  return 0;
}
