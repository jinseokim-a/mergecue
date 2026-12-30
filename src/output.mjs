const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function printable(value) {
  return String(value).replace(controls, c => `\\u{${c.codePointAt(0).toString(16)}}`);
}

function inline(value) {
  const text = printable(value);
  const max = (text.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length), 0);
  const delimiter = '`'.repeat(max + 1);
  return `${delimiter} ${text} ${delimiter}`;
}

export function refName(ref) {
  return ref.replace(/^pr\/([1-9]\d*)$/, '#$1');
}

const labels = {
  'missing-module': 'Missing module',
  'missing-export': 'Missing export',
  'ambiguous-export': 'Ambiguous export',
};

export function render(report, { format = 'text', demo = false, fixed = false } = {}) {
  if (format === 'json') return JSON.stringify(report, null, 2) + '\n';
  const md = format === 'markdown';
  const show = md ? inline : printable;
  const refs = list => list.length ? list.map(r => show(refName(r))).join(' + ') : 'Base';
  const { full, baseline, candidates, findings, checks } = report;
  const lines = [];
  const name = demo ? `MergeCue demo${fixed ? ' · explicit export' : ''}` : 'MergeCue';
  const title = {
    clear: full.stats.files ? 'No new import errors detected' : 'No source files checked',
    conflict: 'Git merge conflict',
    broken: `${full.issues.length} new import error${full.issues.length === 1 ? '' : 's'}`,
  }[full.status];
  lines.push(`${md ? '## ' : ''}${name} — ${title}`, '',
    `Base ${show(report.base.ref)} (${show(report.base.sha.slice(0, 8))}) → ${refs(candidates.map(c => c.ref))}`, '');
  if (report.selection?.mode === 'open') {
    lines.push('Selected the oldest open non-draft PRs targeting ' + show(report.base.ref) + '.' +
      (report.selection.truncated ? ' More PRs may exist beyond this selection.' : ''), '');
  }
  if (full.status === 'conflict') {
    lines.push('Git stopped before the combined import check. Resolve these conflicts first.', '');
    for (const file of full.conflicts.slice(0, 20)) lines.push(`- ${show(file)}`);
    if (!full.conflicts.length) lines.push('Git reported a conflict without listing paths.');
    if (full.conflicts.length > 20) lines.push(`- ${full.conflicts.length - 20} more paths`);
    lines.push('');
  }
  for (const finding of findings.slice(0, 20)) {
    const { issue } = finding;
    const cause = !finding.verified ? 'Reproduced with' :
      finding.interaction ? 'Breaks together' : finding.refs.length === 1 ? 'Fails alone' : 'Isolated combination';
    lines.push(`${md ? '### ' : ''}${cause}  ${refs(finding.refs)}`, '',
      `- ${show(`${issue.file}:${issue.line}`)}  ${labels[issue.kind]}${issue.symbol ? ' ' + show(issue.symbol) : ''} from ${show(issue.specifier)}`);
    if (issue.origins.length) lines.push(`- Sources  ${issue.origins.slice(0, 10).map(show).join(', ')}`);
    if (!finding.verified) lines.push('- Isolation incomplete. A smaller combination may also fail.');
    if (issue.kind === 'ambiguous-export') lines.push('- Choose one provider with an explicit re-export.');
    if (issue.kind === 'missing-module') lines.push('- Check the relative path, filename case and any recent rename.');
    if (issue.kind === 'missing-export') lines.push('- Check the exporting file and the imported name.');
    lines.push('');
  }
  if (findings.length > 20) lines.push(`${findings.length - 20} more findings. Use JSON for the full list.`, '');
  if (demo && !fixed) lines.push(`Try the fix with ${show('mergecue demo --fixed')}.`, '');
  if (report.plan) {
    const { options, optimal, strict } = report.plan;
    lines.push((md ? '### ' : '') + 'Queue alternatives', '');
    if (!options.length) {
      lines.push('No nonempty checked subset met the ' + (strict ? 'strict ' : '') + 'coverage and import requirements.');
    }
    for (const { keep, defer, skippedCount } of options) {
      const decision = defer.length ? 'Keep ' + refs(keep) + ' · Defer ' + refs(defer) : 'Keep the full queue';
      lines.push('- ' + decision + (skippedCount ? ' · Partial coverage (' + skippedCount + ' skipped)' : ''));
    }
    if (!optimal) lines.push('Search incomplete. A larger working combination may exist.');
    else if (options[0]?.defer.length) lines.push('No larger subset passed these checks in the supplied order.');
    lines.push('');
  }
  if (report.exhaustive) {
    lines.push(`${md ? '### ' : ''}All ${checks.length} combinations in input order`, '');
    for (const c of checks) {
      lines.push(`- ${c.status.toUpperCase().padEnd(8)} ${refs(c.refs)}${c.skippedCount ? ' (partial coverage)' : ''}`);
    }
    lines.push('');
  } else {
    lines.push(`Checked ${checks.length} combinations in input order. Other subsets are untested.`, '');
  }
  if (full.status !== 'conflict') {
    lines.push(`${full.stats.files} files · ${full.stats.imports} import checks · ${baseline.issues.length} base issues · ${full.skippedCount} skipped`);
    if (report.skipped.length) {
      lines.push('', 'Coverage is partial. Skipped checks include', '');
      for (const s of report.skipped.slice(0, 4)) {
        lines.push(`- ${show(`${s.file}:${s.line}`)} ${show(s.reason)}${s.specifier ? ' ' + show(s.specifier) : ''}`);
      }
      if (report.skipped.length > 4) lines.push(`- ${report.skipped.length - 4} more. Use JSON for details.`);
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}
