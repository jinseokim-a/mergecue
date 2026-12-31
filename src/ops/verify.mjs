import { posix as path } from 'node:path';
import { parse } from '@babel/parser';
import { createAnalyzer } from '../graph.mjs';

function syntax(text, file) {
  const plugins = [];
  if (/\.(?:ts|mts|tsx)$/.test(file)) plugins.push('typescript');
  if (!/\.m?ts$/.test(file)) plugins.push('jsx');
  try {
    return parse(text, { sourceType: 'module', plugins, attachComment: false }).program;
  } catch {
    throw new Error('Cannot parse the selected JavaScript or TypeScript source.');
  }
}

const secret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?|AKIA)[a-zA-Z0-9_-]{12,}|(?:password|secret|api[_-]?key|token)\s*[:=]\s*['"][^'"\n]{6,}['"]|https?:\/\/[^/\s]+:[^/\s]+@/i;

function checkText(text, label, max) {
  if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || text.includes('\0')) {
    throw new Error(`Missing or invalid ${label} in the deployed revision.`);
  }
  if (Buffer.byteLength(text) > max) throw new Error(`The ${label} exceeds the repair input limit.`);
  if (secret.test(text)) throw new Error('Possible credential in repair input. No source may be shared.');
}

function directNames(files, name) {
  const text = files.get(name);
  if (!text || text.length > 256 * 1024) return [];
  let program;
  try { program = syntax(text, name); } catch { return []; }
  const names = new Set();
  const add = value => {
    if (typeof value === 'string' && /^[a-zA-Z_$][\w$]{0,79}$/.test(value)) names.add(value);
  };
  for (const node of program.body) {
    if (node.type === 'ExportDefaultDeclaration') add('default');
    if (node.type !== 'ExportNamedDeclaration' || node.exportKind === 'type') continue;
    for (const s of node.specifiers) if (s.exportKind !== 'type') add(s.exported?.name ?? s.exported?.value);
    const d = node.declaration;
    if (d?.declare) continue;
    if (d?.type === 'VariableDeclaration') for (const v of d.declarations) add(v.id.name);
    if (['ClassDeclaration', 'FunctionDeclaration', 'TSEnumDeclaration'].includes(d?.type)) add(d.id.name);
  }
  return [...names].slice(0, 60);
}

function localName(consumer, origin) {
  const relative = path.relative(path.dirname(consumer), origin);
  return relative.startsWith('../') ? relative : './' + relative;
}

// Only expose names of relevant modules, never unrelated dependency source.
function hints(files, issue) {
  const origins = issue.origins.slice(0, 6);
  if (!origins.length && issue.kind === 'missing-module' && issue.symbol) {
    let budget = 64;
    for (const [name, text] of files) {
      if (name === issue.file || !text.includes(issue.symbol) || !/\.(?:m?[jt]s|[jt]sx)$/.test(name)) continue;
      if (--budget < 0 || origins.length >= 6) break;
      if (directNames(files, name).includes(issue.symbol)) origins.push(name);
    }
  }
  return origins.map(origin => ({ path: localName(issue.file, origin), exports: directNames(files, origin) }));
}

function runtimeBindings(statement) {
  return statement.specifiers.filter(s => s.importKind !== 'type').map(s => s.local.name).sort();
}

function onlyImportChanged(before, after, file, issues) {
  const imports = text => syntax(text, file).body.filter(n => n.type === 'ImportDeclaration');
  const old = imports(before);
  const next = imports(after);
  if (old.length !== next.length) return false;
  return old.some((a, i) => {
    const b = next[i];
    if (a.importKind === 'type' || b.importKind === 'type') return false;
    if (!issues.some(e => e.specifier === a.source.value && a.loc.start.line <= e.line && a.loc.end.line >= e.line)) return false;
    if (before.slice(0, a.start) !== after.slice(0, b.start) || before.slice(a.end) !== after.slice(b.end)) return false;
    if (JSON.stringify(runtimeBindings(a)) !== JSON.stringify(runtimeBindings(b))) return false;
    if (b.source.value !== a.source.value && !/^\.{1,2}\//.test(b.source.value)) return false;
    return true;
  });
}

function signature(row) {
  return JSON.stringify([row.file, row.specifier, row.kind ?? row.reason, row.symbol ?? '']);
}

function noAdded(before, after) {
  const counts = new Map();
  for (const item of before) {
    const key = signature(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return after.every(row => {
    const key = signature(row);
    const n = counts.get(key);
    if (!n) return false;
    counts.set(key, n - 1);
    return true;
  });
}

function replaceOnce(source, edit) {
  const { before, after } = edit ?? {};
  for (const text of [before, after]) {
    if (typeof text !== 'string' || !text.trim() || text.length > 8192 || !text.isWellFormed() || text.includes('\0')) {
      throw new Error('AI returned an invalid edit.');
    }
  }
  const at = source.indexOf(before);
  if (before === after || at < 0 || at !== source.lastIndexOf(before)) {
    throw new Error('AI edit must change exactly one unique source fragment.');
  }
  const updated = source.slice(0, at) + after + source.slice(at + before.length);
  checkText(updated, 'updated source', 40 * 1024);
  return updated;
}

export async function verifyEdit({ files, runtimeFiles, file, test, propose, run, signal, restored }) {
  const before = files.get(file);
  checkText(before, 'target file', 32 * 1024);
  if (test) checkText(files.get(test), 'test file', 24 * 1024);
  const analyze = createAnalyzer();
  const baseline = analyze(files);
  const issues = baseline.issues.filter(i => i.file === file);
  let red;
  if (test) {
    if (!runtimeFiles || !Buffer.from(runtimeFiles.get(file) ?? '').equals(Buffer.from(before)) ||
        !Buffer.from(runtimeFiles.get(test) ?? '').equals(Buffer.from(files.get(test)))) {
      throw new Error('The full test snapshot does not match the deployed source.');
    }
    red = await run(runtimeFiles, test, { signal });
    if (red.passed || !red.failures || !red.tests) throw new Error('The regression test must fail before requesting a repair.');
  } else if (!issues.length || issues.length > 12 || baseline.skipped.some(s => s.file === file)) {
    throw new Error('Imports mode needs a reproducible import error in a fully checked file. Supply --test for runtime bugs.');
  }
  const context = {
    mode: test ? 'test' : 'imports', file, source: before,
    ...(test ? { test: { file: test, source: files.get(test) } } : {}),
    issues: issues.slice(0, 12).map(issue => ({
      kind: issue.kind, line: issue.line, specifier: issue.specifier, symbol: issue.symbol, providers: hints(files, issue),
    })),
  };
  if (secret.test(JSON.stringify(context))) throw new Error('Possible credential in repair context.');
  signal?.throwIfAborted();
  const after = restored ? restored.after : replaceOnce(before, await propose(context));
  if (restored) {
    if (restored.before !== before || before === after) throw new Error('Saved repair no longer matches the deployed file.');
    checkText(after, 'restored source', 40 * 1024);
  }
  signal?.throwIfAborted();
  if (!test && !onlyImportChanged(before, after, file, issues)) {
    throw new Error('Imports mode only permits editing a failing import while preserving its local bindings.');
  }
  if (test) syntax(after, file);
  const edited = new Map(files);
  edited.set(file, after);
  const checked = analyze(edited);
  if (checked.issues.some(i => i.file === file) || !noAdded(baseline.issues, checked.issues) ||
      !noAdded(baseline.skipped, checked.skipped)) {
    throw new Error('Repair did not clear the target or introduced an import error or coverage gap.');
  }
  if (test) {
    const candidate = new Map(runtimeFiles);
    candidate.set(file, Buffer.from(after));
    const green = await run(candidate, test, { signal });
    if (!green.passed || green.failures !== 0 || green.tests !== red.tests) {
      throw new Error('The same regression test suite did not pass after the repair.');
    }
    return { before, after, reason: `Regression tests passed after repair. ${red.failures} failing before, 0 after, ${red.tests} checked.` };
  }
  return { before, after, reason: `Import check passed after repair. ${issues.length} error${issues.length === 1 ? '' : 's'} before, 0 after. Runtime untested.` };
}
