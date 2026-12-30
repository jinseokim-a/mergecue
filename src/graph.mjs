import { posix as path } from 'node:path';
import { parse } from '@babel/parser';

const extensions = ['.js', '.mjs', '.jsx', '.ts', '.mts', '.tsx'];
const substitutions = new Map([['', extensions], ['.js', ['.ts', '.tsx']], ['.mjs', ['.mts']]]);
const declarationFile = /\.d\.m?ts$/;
const defaultBinding = Symbol('default expression');
const namespace = Symbol('module namespace');
const nameOf = node => node.name ?? node.value;

function* declaredNames(declaration) {
  if (declaration.type !== 'VariableDeclaration') {
    if (declaration.id?.name) yield declaration.id.name;
    return;
  }
  const patterns = declaration.declarations.map(item => item.id);
  while (patterns.length) {
    const pattern = patterns.pop();
    switch (pattern.type) {
      case 'Identifier': yield pattern.name; break;
      case 'AssignmentPattern': patterns.push(pattern.left); break;
      case 'RestElement': patterns.push(pattern.argument); break;
      case 'ObjectPattern':
        for (const prop of pattern.properties) patterns.push(prop.value ?? prop);
        break;
      case 'ArrayPattern':
        for (const item of pattern.elements) if (item) patterns.push(item);
        break;
    }
  }
}

// Unlike static requests these can occur inside arbitrary expressions and functions.
function scanUnsupported(program, summary, locals) {
  const stack = [program];
  while (stack.length) {
    const node = stack.pop();
    if (node.declare || node.importKind === 'type' || node.exportKind === 'type') continue;
    if (node.type === 'ImportExpression') {
      const specifier = node.source.type === 'StringLiteral' ? node.source.value : '';
      summary.notes.push({ line: node.loc.start.line, reason: 'dynamic-import', specifier });
    }
    const commonJS = node.type === 'TSExportAssignment' || node.type === 'TSImportEqualsDeclaration'
      || (node.type === 'CallExpression' && node.callee.name === 'require' && !locals.get('require'))
      || (node.type === 'MemberExpression' && !locals.get(node.object.name) && (node.object.name === 'exports'
        || (node.object.name === 'module' && nameOf(node.property) === 'exports')))
      || (node.type === 'CallExpression' && node.callee.object?.name === 'Object'
        && node.arguments[0]?.name === 'exports' && !locals.get('exports'));
    if (commonJS && !summary.opaque) {
      summary.opaque = true;
      summary.notes.push({ line: node.loc.start.line, reason: 'commonjs', specifier: '' });
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) stack.push(child);
      } else if (value?.type) stack.push(value);
    }
  }
}

// A named export points either to a local binding or to the original request.
// Never put AST nodes or snapshot-specific resolution results in a summary.
function summarize(program) {
  const named = new Map();
  const locals = new Map();
  const summary = { named, requests: [], stars: [], notes: [], opaque: false };
  let defaultIdentifier;
  for (const node of program.body) {
    // A null name checks only module existence (star, namespace or side effect).
    function request(site, name = null) {
      const edge = { line: site.loc.start.line, specifier: node.source.value, name };
      summary.requests.push(edge);
      return edge;
    }
    if (node.type === 'ImportDeclaration') {
      if (!node.specifiers.length && node.importKind !== 'type') request(node);
      for (const spec of node.specifiers) {
        const local = spec.local.name;
        if (node.importKind === 'type' || spec.importKind === 'type') {
          if (!locals.has(local)) locals.set(local, null);
        } else {
          const name = spec.type === 'ImportDefaultSpecifier' ? 'default'
            : spec.imported ? nameOf(spec.imported) : null;
          locals.set(local, request(spec, name));
        }
      }
    } else if (node.type === 'ExportAllDeclaration') {
      if (node.exportKind !== 'type') summary.stars.push(request(node));
    } else if (node.type === 'ExportNamedDeclaration' && !node.declaration) {
      if (node.exportKind === 'type') continue;
      if (node.source && !node.specifiers.length) request(node);
      for (const spec of node.specifiers) {
        if (spec.exportKind === 'type') continue;
        const local = spec.local ? nameOf(spec.local) : null;
        named.set(nameOf(spec.exported), node.source ? request(spec, local) : local);
      }
    } else {
      const decl = node.declaration ?? node;
      const erased = decl.declare || decl.importKind === 'type' || decl.type === 'TSDeclareFunction'
        || decl.type === 'TSInterfaceDeclaration' || decl.type === 'TSTypeAliasDeclaration';
      for (const name of declaredNames(decl)) {
        // TypeScript allows a type and a value to share a name. Keep the value.
        if (erased && locals.has(name)) continue;
        locals.set(name, erased ? null : name);
        if (!erased && node.type === 'ExportNamedDeclaration') named.set(name, name);
      }
      if (node.type === 'ExportDefaultDeclaration' && !erased) {
        if (decl.type === 'Identifier') defaultIdentifier = decl.name;
        const declaration = decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration';
        named.set('default', declaration && decl.id ? decl.id.name : defaultBinding);
      }
    }
  }
  scanUnsupported(program, summary, locals);
  // Exports may precede imports; erased local aliases must not shadow a runtime star.
  if (locals.get(defaultIdentifier) === null) named.delete('default');
  for (const [name, binding] of named) {
    const local = locals.get(binding);
    if (local === null) named.delete(name);
    else if (local !== undefined) named.set(name, local);
  }
  return summary;
}

function parseFile(file, source) {
  const opaque = (reason, line = 1) => ({ opaque: true, requests: [], notes: [{ line, reason, specifier: '' }] });
  if (declarationFile.test(file) || !extensions.includes(path.extname(file))) return opaque('unsupported-file');
  if (source.length > 1024 * 1024) return opaque('file-too-large');
  const plugins = /\.m?ts$/.test(file) ? [] : ['jsx'];
  if (/\.(?:ts|mts|tsx)$/.test(file)) plugins.push('typescript');
  let ast;
  try {
    ast = parse(source, { sourceType: 'module', plugins, attachComment: false, createImportExpressions: true });
  } catch (error) {
    if (error instanceof RangeError) return opaque('parser-limit');
    if (error instanceof SyntaxError) return opaque('syntax-error', error.loc?.line);
    throw error;
  }
  return summarize(ast.program);
}

function resolvePath(files, file, specifier) {
  if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return { reason: 'external' };
  if (/[\\%?#\x00-\x1f]/.test(specifier) || declarationFile.test(specifier)) {
    return { reason: 'unsupported-specifier' };
  }
  const base = path.join(path.dirname(file), specifier);
  if (files.has(base)) return { target: base };
  const directory = /(?:^|\/)\.{0,2}$/.test(specifier);
  const ext = directory ? '' : path.extname(base);
  if (ext && !extensions.includes(ext)) return { reason: 'unsupported-extension' };
  const stem = base.slice(0, base.length - ext.length);
  const candidates = directory ? [] : (substitutions.get(ext) ?? []);
  let matches = candidates.map(suffix => stem + suffix).filter(p => !declarationFile.test(p) && files.has(p));
  if (!matches.length && !ext) {
    matches = extensions.map(suffix => path.join(base, 'index' + suffix)).filter(p => files.has(p));
  }
  return matches.length > 1 ? { reason: 'ambiguous-path' } : { target: matches[0] };
}

// Walk (module, export name) pairs, not paths. A cycle contributes no new
// binding, and two paths to the same (defining module, local name) agree.
function createResolver(modules, targets) {
  const memo = new Map();
  // Limit work across the snapshot as well as outstanding branches per lookup.
  let remaining = 2_000_000;
  function search(root, symbol, chain) {
    const pending = [{ file: root, name: symbol }];
    const seen = new Map();
    const providers = new Map();
    let branched = false;
    let ambiguous = false;
    while (pending.length) {
      const { file, name } = pending.pop();
      const mod = modules.get(file);
      if (!mod || mod.opaque) return { reason: 'unknown-exports' };
      if (--remaining < 0) return { reason: 'resolution-limit' };
      // Keep names separate from paths: a long name can cross thousands of files.
      if (!seen.has(name)) seen.set(name, new Set());
      if (seen.get(name).has(file)) continue;
      seen.get(name).add(file);
      // Only the unbranched prefix necessarily has the root's full result.
      if (!branched) {
        if (!memo.has(name)) memo.set(name, new Map());
        const answers = memo.get(name);
        if (answers.has(file)) return answers.get(file);
        chain.push({ answers, file });
      }
      const binding = name === null ? namespace : mod.named.get(name);
      if (binding === undefined) {
        if (name === 'default') continue;
        if (pending.length + mod.stars.length > 100_000) return { reason: 'resolution-limit' };
        if (mod.stars.length > 1) branched = true;
        for (const star of mod.stars) pending.push({ file: targets.get(star), name });
      } else if (typeof binding === 'object') {
        pending.push({ file: targets.get(binding), name: binding.name });
      } else {
        if (providers.has(file) && providers.get(file) !== binding) ambiguous = true;
        providers.set(file, binding);
      }
    }
    if (!providers.size) return { kind: 'missing-export' };
    if (ambiguous || providers.size > 1) return { kind: 'ambiguous-export', origins: [...providers.keys()].sort() };
    return {};
  }
  return (file, symbol) => {
    const chain = [];
    const result = search(file, symbol, chain);
    for (const { answers, file } of chain) answers.set(file, result);
    return result;
  };
}

function check(files, modules) {
  const issues = [];
  const skipped = [];
  const targets = new Map();
  function skip(file, { line, specifier }, reason) {
    // A URL or loader query may contain credentials. Never echo parser messages.
    skipped.push({ file, line, reason, specifier: /[:?#\x00-\x1f]/.test(specifier) ? '' : specifier });
  }
  for (const [file, mod] of modules) {
    const paths = new Map();
    for (const note of mod.notes) skip(file, note, note.reason);
    for (const edge of mod.requests) {
      const { specifier } = edge;
      if (!paths.has(specifier)) paths.set(specifier, resolvePath(files, file, specifier));
      const { target, reason } = paths.get(specifier);
      if (reason) skip(file, edge, reason);
      else targets.set(edge, target);
    }
  }
  const resolve = createResolver(modules, targets);
  for (const [file, mod] of modules) {
    for (const edge of mod.requests) {
      if (!targets.has(edge)) continue;
      const target = targets.get(edge);
      const { line, specifier, name } = edge;
      if (target === undefined) {
        issues.push({ kind: 'missing-module', file, line, specifier, symbol: name ?? '', origins: [] });
      } else if (name !== null) {
        const { kind, reason, origins } = resolve(target, name);
        if (reason) skip(file, edge, reason);
        if (kind) issues.push({ kind, file, line, specifier, symbol: name, origins: origins ?? [target] });
      }
    }
  }
  skipped.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
  return { issues, skipped, stats: { files: files.size, imports: targets.size } };
}

export function createAnalyzer() {
  // Keep at most one snapshot's source references, bounded by both count and size.
  let previous = new Map();
  return function analyze(files) {
    const modules = new Map();
    const next = new Map();
    let characters = 0;
    for (const file of [...files.keys()].sort()) {
      const source = files.get(file);
      const prior = previous.get(file);
      const summary = prior?.source === source ? prior.summary : parseFile(file, source);
      modules.set(file, summary);
      if (next.size < 10_000 && characters + source.length <= 16 * 1024 * 1024) {
        next.set(file, { source, summary });
        characters += source.length;
      }
    }
    previous = next;
    return check(files, modules);
  };
}
