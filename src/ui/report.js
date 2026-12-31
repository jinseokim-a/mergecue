'use strict';

// The browser replays real checks from the CLI. A missing subset is untested.
const byId = id => document.getElementById(id);
const { report, alternate, fixed, demo, repository, version } = JSON.parse(byId('payload').textContent);
const names = refs => refs.map(ref => ref.replace(/^pr\/(\d+)$/, '#$1')).join(' + ') || 'Base';
const groupKey = refs => JSON.stringify(refs);
// Keep the exact labels in the queue, accessible names and selected result.
// Condense unusually long labels in the grid to prevent a single oversized row.
function compactNames(refs) {
  return refs.map(ref => {
    const chars = Array.from(names([ref]));
    if (chars.length <= 18) return chars.join('');
    const position = current.candidates.findIndex(c => c.ref === ref) + 1;
    return position + '. ' + chars.slice(0, 7).join('') + '…' + chars.slice(-5).join('');
  }).join(' + ') || 'Base';
}

function combinationLabel(refs) {
  if (demo && refs.length === 3) return 'All three';
  if (current.candidates.length <= 4 || refs.length <= 3) return compactNames(refs);
  const omitted = current.full.refs.filter(ref => !refs.includes(ref));
  if (!omitted.length) return 'Full queue';
  return omitted.length < refs.length ? 'Except ' + compactNames(omitted) : compactNames(refs);
}
let showingFix = fixed;
let current = report;
const toggles = new Map();
const combinations = new Map();
const alternatives = new Map();
const notes = {
  'ambiguous-export': 'Ambiguous export', 'missing-module': 'Missing module', 'missing-export': 'Missing export',
};

function make(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function stateOf(check) {
  if (!check) return 'unknown';
  return check.status === 'clear' && (!check.stats.files || check.skippedCount) ? 'partial' : check.status;
}

function setSelection(refs) {
  for (const [ref, input] of toggles) input.checked = refs.includes(ref);
  update();
}

function setupQueue() {
  byId('mode').textContent = demo ? 'Interactive demo' : 'Import rehearsal';
  byId('queue-title').textContent = demo || current.repository ? 'Pull requests' : 'Git revisions';
  byId('tip').textContent = demo ? 'Turn off any PR to test the pair.'
    : 'Select revisions to inspect a saved combination. Merge order stays fixed.';
  byId('source').textContent = demo ? 'billing / main' :
    `${repository || 'Local repository'}  /  ${current.base.ref} @ ${current.base.sha.slice(0, 8)}`;

  for (const { ref, sha } of current.candidates) {
    const row = make('label', undefined, 'choice');
    const copy = make('span', undefined, 'choice-text');
    copy.append(make('span', names([ref]), 'ref'),
      make('span', demo ? demo.descriptions[ref] : sha.slice(0, 8), demo ? 'change' : 'sha'));
    const input = make('input');
    input.type = 'checkbox';
    input.checked = true;
    input.addEventListener('change', update);
    row.append(copy, input);
    byId('queue').append(row);
    toggles.set(ref, input);
  }

  byId('select-all').addEventListener('click', () => {
    const all = [...toggles.keys()];
    setSelection(all.every(ref => toggles.get(ref).checked) ? [] : all);
  });
  if (current.selection?.mode === 'open') {
    const note = byId('selection-note');
    note.hidden = false;
    note.textContent = 'Oldest open, non-draft PRs first.' +
      (current.selection.truncated ? ' More PRs may exist beyond this selection.' : '');
  }
  byId('restore-queue').addEventListener('click', event => {
    if (event.currentTarget.getAttribute('aria-disabled') === 'true') return;
    setSelection([...toggles.keys()]);
    byId('plan-live').textContent = 'Showing the full queue.';
  });
  if (!demo) return;
  byId('show-incidents').hidden = false;
  byId('command').textContent = 'npx --yes github:jinseokim-a/mergecue#v' + version +
    ' github OWNER/REPO --open --plan --html report.html';
  byId('diagram').hidden = byId('repair').hidden = byId('start').hidden = false;
  byId('patch').textContent = '+ ' + demo.fixLine;
  byId('toggle-fix').addEventListener('click', () => {
    showingFix = !showingFix;
    current = showingFix === fixed ? report : alternate;
    populateChecks();
    update();
  });
}

// Plans refer exclusively to combinations saved by the CLI. A preview only
// changes this document's selection and never alters the original queue.
function populatePlan() {
  const plan = current.plan;
  const container = byId('alternatives');
  byId('plan').hidden = !plan;
  alternatives.clear();
  container.replaceChildren();
  if (!plan) return;
  const first = plan.options[0];
  const count = current.candidates.length;
  const complete = first && first.defer.length === 0;
  const coverage = first?.skippedCount ? ' Coverage is partial.' : '';
  const proof = plan.optimal ? '' : ' Larger combinations may still work.';
  byId('plan-title').textContent = !first ? 'No qualifying alternative' :
    complete ? 'Full queue retained' : 'Keep ' + first.keep.length + ' of ' + count + ' changes';
  byId('plan-note').textContent = !first
    ? (plan.strict ? 'No tested group passed with full coverage.' : 'No nonempty group passed the available import checks.') + proof
    : complete ? 'The full queue has no new errors in checked imports.' + coverage
    : 'Preview a tested combination. Your branches stay unchanged.' + proof;
  for (const option of plan.options) {
    if (!option.defer.length) continue;
    const key = groupKey(option.keep);
    const button = make('button', undefined, 'alternative');
    button.type = 'button';
    const defer = names(option.defer);
    const keep = names(option.keep);
    const label = compactNames(option.defer);
    const retained = option.keep.length > 3 ? option.keep.length + ' changes' : compactNames(option.keep);
    const skips = option.skippedCount ? ' · ' + option.skippedCount + ' skipped' : '';
    const copy = make('span', undefined, 'option-text');
    copy.append(make('strong', 'Defer ' + label), make('span', 'Keep ' + retained + skips));
    const marker = make('span', undefined, 'choice-marker');
    marker.setAttribute('aria-hidden', 'true');
    button.setAttribute('aria-label', 'Preview: defer ' + defer + ', keep ' + keep + skips);
    button.title = 'Defer ' + defer + ' · Keep ' + keep + skips;
    button.append(copy, marker);
    button.addEventListener('click', () => {
      setSelection(option.keep);
      byId('plan-live').textContent = 'Showing ' + keep + '. Deferred ' + defer + '.' + skips;
    });
    alternatives.set(key, button);
    container.append(button);
  }
}

function populateChecks() {
  populatePlan();
  populateCoverage();
  const container = byId('subsets');
  combinations.clear();
  container.replaceChildren();
  const ordered = [...current.checks].sort((a, b) => a.refs.length - b.refs.length);
  const counts = new Map();
  const labels = { clear: '✓ Clear', broken: '× Broken', conflict: '× Conflict', partial: '• Partial' };
  for (const check of ordered) {
    const state = stateOf(check);
    counts.set(state, (counts.get(state) || 0) + 1);
    const button = make('button', undefined, 'combo');
    button.type = 'button';
    button.dataset.state = state;
    const label = combinationLabel(check.refs);
    if (label !== names(check.refs)) {
      button.title = names(check.refs);
      button.setAttribute('aria-label', label + '. ' + button.title + ', ' + labels[state]);
    }
    button.append(make('span', label), make('span', labels[state], 'state'));
    button.addEventListener('click', () => setSelection(check.refs));
    container.append(button);
    combinations.set(groupKey(check.refs), { check, button });
  }
  byId('tally').textContent = [...counts].map(([state, n]) => `${n} ${state}`).join('  ·  ');
  byId('matrix-note').textContent = current.exhaustive
    ? 'All subsets were checked in order. Select a result to replay it.'
    : 'Only saved combinations are shown. Untested selections have no verdict.';
}

function showDemo(check, refs) {
  const addsDate = refs.includes('pr/41');
  const addsFormat = refs.includes('pr/42');
  const imports = refs.includes('pr/43');
  const broken = check.status === 'broken';
  const both = addsDate && addsFormat && !showingFix;
  const choseMoney = showingFix && addsDate;
  byId('headline').textContent = broken ? 'Three PRs break one import.' :
    !refs.length ? 'The base passes.' :
    choseMoney && imports ? 'The import works again.' :
    refs.length === 1 ? 'This PR passes alone.' : 'This pair passes.';
  byId('explanation').textContent = broken
    ? 'Git merges all three cleanly. Only the full set breaks the “format” import in invoice.mjs.'
    : !refs.length ? 'Select a pull request to start assembling the queue again.'
    : !imports ? 'The invoice module is absent. Select #43 to import “format” from the index.'
    : choseMoney ? 'The explicit export in index.mjs selects the currency formatter from money.mjs.'
    : !addsDate ? 'Only the money helpers are re-exported. Select #41 to include the date helpers.'
    : 'The date module has no “format” export yet. Select #42 to add one.';
  const providers = both
    ? 'Both money.mjs and date.mjs supply format to index.mjs.'
    : choseMoney ? 'index.mjs explicitly exports format from money.mjs.'
    : 'Only money.mjs supplies format to index.mjs.';
  const consumer = !imports ? 'The invoice module is absent.' : broken
    ? 'The format import in invoice.mjs is ambiguous.' : 'invoice.mjs imports the currency formatter.';
  byId('trace').setAttribute('aria-label', providers + ' ' + consumer);
  byId('date-export').textContent = addsFormat ? 'format' : 'now';
  byId('resolution').textContent = both ? '2 providers' : choseMoney ? 'explicit' : '1 provider';
  byId('call').textContent = !imports ? 'absent' : broken ? 'ambiguous' : 'format';
  byId('date').classList.toggle('quiet', !both);
  byId('client').classList.toggle('quiet', !imports);
  byId('barrel').classList.toggle('warn', broken);
  byId('client').classList.toggle('warn', broken);
  for (const id of ['date-line', 'vertical-date']) byId(id).classList.toggle('quiet-line', !both);
  for (const id of ['client-line', 'vertical-client']) byId(id).classList.toggle('quiet-line', !imports);
  for (const line of byId('trace').querySelectorAll('path')) line.classList.toggle('warn-line', broken);
  byId('import-line').textContent = imports ? "import { format } from './index.mjs';" : '// No invoice module in this selection';
  byId('patch-label').textContent = showingFix
    ? addsDate ? 'Applied to index.mjs in this demo' : 'Fix enabled for #41, currently excluded'
    : 'Suggested edit to index.mjs in #41';
  byId('toggle-fix').setAttribute('aria-pressed', String(showingFix));
  byId('toggle-fix').textContent = showingFix ? 'Undo fix' : 'Try the fix';
  byId('tip').textContent = showingFix ? 'Try all three together, then undo the fix to compare.' :
    'Turn off any PR to test the pair.';
}

function showReport(check, refs, state) {
  const target = byId('details');
  target.scrollTop = 0;
  target.replaceChildren();
  byId('stage-title').textContent = 'Selected result';
  const headlines = {
    unknown: 'This selection was not checked.',
    conflict: 'Git found a merge conflict.',
    clear: 'No new import errors detected.',
    partial: 'Coverage is incomplete.',
    broken: 'The merged imports break.',
  };
  byId('headline').textContent = headlines[state];
  byId('explanation').textContent = refs.length ? names(refs) : 'Base revision only';
  if (!check) {
    target.append(make('p', 'Choose a saved combination below or rerun MergeCue with just these revisions.'));
    return;
  }
  if (state === 'conflict') {
    target.append(make('p', 'Resolve the Git conflict before checking the merged imports.'));
    for (const path of check.conflicts) target.append(make('p', path));
    return;
  }
  target.append(make('p', `${check.stats.files} source files · ${check.stats.imports} import checks · ${check.skippedCount} skipped`));
  if (!check.stats.files) target.append(make('p', 'No supported JS or TS source files were found. Check the repository and selected refs.'));
  else if (check.skippedCount) target.append(make('p', 'Review unsupported imports separately before merging.'));
  if (!check.issues.length) target.append(make('p', `No additional errors in checked imports. Base issues: ${current.baseline.issues.length}.`));
  for (const [i, issue] of check.issues.slice(0, 100).entries()) {
    const item = make('article');
    item.append(make('h3', `${notes[issue.kind]} ${issue.symbol}`),
      make('code', `${issue.file}:${issue.line}  →  ${issue.specifier}`));
    if (issue.origins.length) item.append(make('p', `Sources: ${issue.origins.join(', ')}`));
    if (refs.length === current.candidates.length) {
      const finding = current.findings[i];
      if (finding) {
        const title = !finding.verified ? 'Reproduced with' : finding.interaction ? 'Breaks together' :
          finding.refs.length === 1 ? 'Fails alone' : 'Isolated combination';
        item.append(make('p', `${title}: ${names(finding.refs)}`));
        if (finding.refs.length < refs.length) {
          const select = make('button', 'Select this combination', 'select-proof');
          select.type = 'button';
          select.addEventListener('click', () => {
            setSelection(finding.refs);
            combinations.get(groupKey(finding.refs))?.button.focus();
          });
          item.append(select);
        }
      }
    }
    target.append(item);
  }
  if (check.issues.length > 100) target.append(make('p', 'Showing 100 errors. Download JSON for the full list.'));
}

function update() {
  byId('plan-live').textContent = '';
  const refs = [...toggles].filter(([, input]) => input.checked).map(([ref]) => ref);
  const key = groupKey(refs);
  const check = combinations.get(key)?.check;
  const state = stateOf(check);
  byId('select-all').textContent = refs.length === toggles.size ? 'Clear all' : 'Select all';
  for (const [id, { button }] of combinations) button.setAttribute('aria-pressed', String(id === key));
  for (const [id, button] of alternatives) button.setAttribute('aria-pressed', String(id === key));
  // Keep the reset control in place when users step through alternatives.
  byId('restore-queue').setAttribute('aria-disabled', String(refs.length === toggles.size));
  byId('stage').dataset.state = state;
  byId('verdict').textContent = {
    clear: '✓ No new errors', broken: '× Import error', conflict: '× Git conflict',
    partial: '• Partial check', unknown: '– Untested',
  }[state];
  if (demo) showDemo(check, refs);
  else showReport(check, refs, state);
}

function populateCoverage() {
  const coverage = byId('coverage');
  const skipped = current.skipped;
  const baseIssues = current.baseline.issues;
  byId('coverage-title').textContent = `Full queue coverage · ${baseIssues.length} base issues · ${skipped.length} skipped`;
  coverage.replaceChildren(make('p', current.full.status === 'conflict'
    ? 'Git could not merge this queue. No combined import check was possible.'
    : 'MergeCue checks static relative imports and supported JS and TS path aliases. It never runs application code. Runtime behavior, dependencies and type correctness need separate tests.'));
  for (const { file, line, kind } of baseIssues.slice(0, 50)) coverage.append(make('p', `${file}:${line} · ${notes[kind]} in base`));
  for (const { file, line, reason, specifier } of skipped.slice(0, 50)) {
    coverage.append(make('p', `${file}:${line} · ${reason.replaceAll('-', ' ')} ${specifier}`));
  }
  if (skipped.length > 50 || baseIssues.length > 50) coverage.append(make('p', 'Download JSON for all entries.'));
}

byId('save').addEventListener('click', () => {
  const link = make('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(current, null, 2) + '\n'], { type: 'application/json' }));
  link.href = url;
  link.download = 'mergecue-report.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
byId('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(byId('command').textContent);
    byId('copy').textContent = 'Copied';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(byId('command'));
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    byId('copy').textContent = 'Copy manually';
  }
});
setupQueue();
populateChecks();
update();
