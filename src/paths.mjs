import { posix as path } from 'node:path';

const extensions = ['.js', '.mjs', '.jsx', '.ts', '.mts', '.tsx'];
const substitutions = new Map([['', extensions], ['.js', ['.ts', '.tsx']], ['.mjs', ['.mts']]]);
const declarationFile = /\.d\.m?ts$/;
const relative = /^\.{1,2}(?:\/|$)/;
const external = { reason: 'external' };
const invalid = { reason: 'invalid-config' };
const unsupported = { reason: 'unsupported-alias' };
const limit = { reason: 'resolution-limit' };

export function isConfigPath(file) {
  return file.endsWith('.json') && /(?:^|\/)[tj]sconfig(?:\.[^/]+)?\.json$/.test(file);
}

export function isSourcePath(file) {
  return !declarationFile.test(file) && extensions.includes(path.extname(file));
}

function resolveLocal(modules, base, specifier) {
  if (modules.has(base)) return { target: base };
  const directory = /(?:^|\/)\.{0,2}$/.test(specifier);
  const ext = directory ? '' : path.extname(base);
  if (ext && !extensions.includes(ext)) return { reason: 'unsupported-extension' };
  const stem = base.slice(0, base.length - ext.length);
  const candidates = directory ? [] : (substitutions.get(ext) ?? []);
  let matches = candidates.map(suffix => stem + suffix).filter(p => !declarationFile.test(p) && modules.has(p));
  if (!matches.length && !ext) {
    matches = extensions.map(suffix => path.join(base, 'index' + suffix)).filter(p => modules.has(p));
  }
  return matches.length > 1 ? { reason: 'ambiguous-path' } : { target: matches[0] };
}

// Tokenize contiguously: only discard comments and trailing commas *between*
// tokens. Keep strings (including escapes) intact and let JSON.parse validate.
function parseJSONC(source) {
  const token = /"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[ \t\r\n]+|[a-z0-9+.E-]+|[{}[\],:]/y;
  token.lastIndex = source.startsWith('\uFEFF') ? 1 : 0;
  const parts = [];
  while (token.lastIndex < source.length) {
    const match = token.exec(source);
    if (!match) return;
    const [part] = match;
    if (part[0] === '/' || /\s/.test(part[0])) continue;
    if (part === ',' && ['[', '{', ','].includes(parts.at(-1))) return;
    if ((part === '}' || part === ']') && parts.at(-1) === ',') parts.pop();
    parts.push(part);
  }
  try {
    return JSON.parse(parts.join(' '));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unsafe = /[\\:%?#\x00-\x1f*]|\$\{|^\/|(?:^|\/)(?:node_modules|\.git)(?:\/|$)/i;

function localPath(dir, value) {
  if (typeof value !== 'string' || value.length > 4096 || unsafe.test(value)) return;
  const base = path.join(dir, value);
  if (base !== '..' && !base.startsWith('../') && base.length <= 4096) return base;
}

function parseTargets(values, wildcard) {
  if (!Array.isArray(values) || !values.length) return unsupported;
  if (values.length > 32) return limit;
  for (const value of values) {
    if (typeof value !== 'string' || !value || value.length > 4096) return unsupported;
    const star = value.indexOf('*');
    if (star >= 0 && (!wildcard || star !== value.lastIndexOf('*'))) return unsupported;
  }
  return { values };
}

function parseConfig(file, source) {
  const data = parseJSONC(source);
  if (!object(data)) return invalid;
  const options = data.compilerOptions === undefined ? {} : data.compilerOptions;
  if (!object(options)) return invalid;
  const dir = path.dirname(file);
  const result = {};
  if (data.extends !== undefined) {
    if (typeof data.extends !== 'string' || !/^\.{1,2}\//.test(data.extends)) return invalid;
    const base = localPath(dir, data.extends);
    if (!base) return invalid;
    result.parent = base.endsWith('.json') ? base : base + '.json';
  }
  if (options.baseUrl !== undefined) {
    result.baseUrl = localPath(dir, options.baseUrl);
    if (!result.baseUrl) return invalid;
  }
  if (options.verbatimModuleSyntax !== undefined) {
    if (typeof options.verbatimModuleSyntax !== 'boolean') return invalid;
    result.verbatim = options.verbatimModuleSyntax;
  }
  if (options.paths !== undefined) {
    if (!object(options.paths)) return invalid;
    const exact = new Map();
    const patterns = [];
    for (const [key, values] of Object.entries(options.paths)) {
      if (exact.size + patterns.length >= 1024 || key.length > 4096) return limit;
      const star = key.indexOf('*');
      if (star < 0) exact.set(key, parseTargets(values, false));
      else {
        const last = key.lastIndexOf('*');
        const targets = star === last ? parseTargets(values, true) : unsupported;
        patterns.push({ prefix: key.slice(0, star), suffix: key.slice(last + 1), targets });
      }
    }
    patterns.sort((a, b) => b.prefix.length - a.prefix.length);
    result.paths = { dir, exact, patterns };
  }
  return result;
}

function configLookup(configs) {
  const parsed = new Map();
  const directories = new Map();
  let characters = 4 * 1024 * 1024;

  // Each option is inherited as a whole. A baseUrl stays anchored to its
  // declaring file; without one, the paths declaration supplies the directory.
  function inherit(file) {
    const seen = new Set();
    const options = {};
    for (let current = file; current; ) {
      if (seen.has(current) || !configs.has(current)) return invalid;
      if (seen.size >= 32) return limit;
      seen.add(current);
      if (!parsed.has(current)) {
        const source = configs.get(current);
        if (source.length > 256 * 1024 || source.length > characters) return limit;
        characters -= source.length;
        parsed.set(current, parseConfig(current, source));
      }
      const config = parsed.get(current);
      if (config.reason) return config;
      options.baseUrl ??= config.baseUrl;
      options.paths ??= config.paths;
      options.verbatim ??= config.verbatim;
      current = config.parent;
    }
    return options;
  }

  function nearest(dir) {
    let current = dir;
    for (let depth = 0; depth < 64; depth++) {
      if (directories.has(current)) return directories.get(current);
      const prefix = current === '.' ? '' : current + '/';
      const file = configs.has(prefix + 'tsconfig.json') ? prefix + 'tsconfig.json' : prefix + 'jsconfig.json';
      if (configs.has(file)) {
        const config = inherit(file);
        directories.set(current, config);
        return config;
      }
      if (current === '.') return external;
      current = path.dirname(current);
    }
    return limit;
  }

  return dir => {
    if (!directories.has(dir)) directories.set(dir, nearest(dir));
    return directories.get(dir);
  };
}

export function createPathResolver(modules, configs) {
  const configFor = configs.size ? configLookup(configs) : null;
  // Bound work across the snapshot, including repeated long prefix comparisons
  // and fallback probes. Cache only within the effective config for this tree.
  let remaining = 64 * 1024 * 1024;
  let cached = 0;
  function alias({ paths, baseUrl }, specifier) {
    let targets = paths.exact.get(specifier);
    let capture;
    if (!targets) {
      for (const pattern of paths.patterns) {
        const { prefix, suffix } = pattern;
        remaining -= 16 + prefix.length + suffix.length;
        if (remaining < 0) return limit;
        if (specifier.length < prefix.length + suffix.length ||
            !specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
        capture = specifier.slice(prefix.length, specifier.length - suffix.length);
        targets = pattern.targets;
        break;
      }
    }
    if (!targets) return external;
    if (targets.reason) return targets;
    if (!specifier || unsafe.test(specifier) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(specifier)) return unsupported;
    const dir = baseUrl ?? paths.dir;
    for (const value of targets.values) {
      remaining -= 32 + dir.length + value.length + specifier.length;
      if (remaining < 0) return limit;
      const target = capture === undefined ? value : value.replace('*', () => capture);
      const base = localPath(dir, target);
      if (!base || declarationFile.test(target)) return unsupported;
      const result = resolveLocal(modules, base, target);
      if (result.target && !isSourcePath(result.target)) return { reason: 'unsupported-extension' };
      if (result.reason || result.target !== undefined) return result;
    }
    return { reason: 'unresolved-alias' };
  }

  function resolvePath(file, specifier) {
    if (relative.test(specifier)) {
      if (/[\\%?#\x00-\x1f]/.test(specifier) || declarationFile.test(specifier)) {
        return { reason: 'unsupported-specifier' };
      }
      return resolveLocal(modules, path.join(path.dirname(file), specifier), specifier);
    }
    if (!configFor) return external;
    if (file.length > 4096 || specifier.length > 4096) return limit;
    const config = configFor(path.dirname(file));
    if (config.reason) return config;
    if (!config.paths) return external;
    config.answers ??= new Map();
    if (config.answers.has(specifier)) return config.answers.get(specifier);
    const result = alias(config, specifier);
    if (cached++ < 10_000) config.answers.set(specifier, result);
    return result;
  }

  // Re-evaluate compiler options in each snapshot. An unchanged import can
  // change from a type-only reference to a preserved runtime request.
  const preservesImports = file => configFor?.(path.dirname(file)).verbatim === true;
  return { resolvePath, preservesImports };
}
