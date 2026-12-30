import { planQueue } from './plan.mjs';

function validate(base, refs, maxChecks) {
  if (!Array.isArray(refs)) throw new TypeError('refs must be an array');
  if (refs.length < 1 || refs.length > 20) throw new RangeError('Expected 1 to 20 refs');
  for (const ref of [base, ...refs]) {
    if (typeof ref !== 'string' || !ref.trim() || /[\x00-\x20\x7f]/u.test(ref)) {
      throw new TypeError('Base and candidate refs must be nonempty strings without spaces or control characters');
    }
  }
  if (new Set(refs).size !== refs.length) throw new RangeError('Candidate refs must be unique');
  const minimum = refs.length <= 4 ? 2 ** refs.length : refs.length + 2;
  if (!Number.isSafeInteger(maxChecks) || maxChecks < minimum) {
    throw new RangeError(`maxChecks must be an integer of at least ${minimum} for ${refs.length} refs`);
  }
}

function occurrences(issues) {
  const indexed = issues.map((issue, index) => ({ issue, index }));
  return Map.groupBy(indexed, ({ issue: { kind, file, specifier, symbol } }) =>
    JSON.stringify([kind, file, specifier, symbol]));
}

// Use the same one-to-one matching against the baseline and against full-tree
// findings. Lines break ties between repeated imports but are not part of identity.
function compare(issues, reference) {
  const matched = new Set();
  const added = new Set();
  for (const [key, group] of occurrences(issues)) {
    const expected = reference.get(key) ?? [];
    const lines = Map.groupBy(expected, item => item.issue.line);
    const moved = [];
    for (const { issue, index } of group) {
      const exact = lines.get(issue.line)?.pop();
      if (exact) matched.add(exact.index);
      else moved.push(index);
    }
    const remaining = expected.filter(item => !matched.has(item.index));
    for (const [i, index] of moved.entries()) {
      if (i < remaining.length) matched.add(remaining[i].index);
      else added.add(index);
    }
  }
  return { matched, added: issues.filter((_, index) => added.has(index)) };
}

// Each candidate owns one bit. Increasing bits always reconstruct the input order.
function members(mask) {
  const bits = [];
  for (let bit = 1; bit <= mask; bit *= 2) {
    if (mask & bit) bits.push(bit);
  }
  return bits;
}

function reduceWitness(start, reproduces) {
  let witness = start;
  let active = members(witness);
  for (let width = Math.floor(active.length / 2); width > 1; width = Math.floor(width / 2)) {
    for (let i = 0; i + width <= active.length; i += width) {
      const chunk = active.slice(i, i + width).reduce((a, b) => a | b);
      const trial = witness ^ chunk;
      if (reproduces(trial)) witness = trial;
    }
    active = members(witness);
  }

  // A later removal can make an earlier one possible, even if it previously fixed the issue.
  for (;;) {
    const removable = members(witness).find(bit => reproduces(witness ^ bit));
    if (!removable) return;
    witness ^= removable;
  }
}

// A bare specifier can switch between an external package and a local alias
// across snapshots. Only a skip for the same request should block attribution.
function gaps(skipped) {
  const unresolved = new Map();
  for (const { file, specifier, reason } of skipped) {
    if (['dynamic-import', 'unsupported-extension', 'unsupported-specifier'].includes(reason)) continue;
    if (!specifier && (reason === 'external' || reason === 'implicit-type-import')) continue;
    if (!unresolved.has(file)) unresolved.set(file, new Set());
    unresolved.get(file).add(specifier);
  }
  return unresolved;
}

export function rehearse({ repo, analyze, base, refs, maxChecks = 120, plan = false, strict = false }) {
  validate(base, refs, maxChecks);
  if (typeof plan !== 'boolean' || typeof strict !== 'boolean') throw new TypeError('plan and strict must be booleans');
  const resolve = ref => ({ ref, sha: repo.resolve(ref) });
  const resolvedBase = resolve(base);
  const candidates = refs.map(resolve);
  const all = (1 << candidates.length) - 1;
  const baseline = analyze(repo.sources(resolvedBase.sha));
  const existing = occurrences(baseline.issues);
  const merges = new Map([[0, { ok: true, commit: resolvedBase.sha }]]);
  const checked = new Map();
  const coverage = new WeakMap();
  let skipped = [];

  function merge(mask) {
    if (merges.has(mask)) return merges.get(mask);
    const last = Math.floor(Math.log2(mask));
    const prefix = merge(mask ^ (1 << last));
    const result = prefix.ok ? repo.merge(prefix.commit, candidates[last].sha) : prefix;
    merges.set(mask, result);
    return result;
  }

  function check(mask) {
    if (checked.has(mask)) return checked.get(mask);
    if (checked.size >= maxChecks) return undefined;
    const merged = merge(mask);
    const subset = candidates.filter((_, i) => mask & (1 << i)).map(candidate => candidate.ref);
    let report;
    if (merged.ok) report = mask === 0 ? baseline : analyze(repo.sources(merged.commit));
    if (mask === all && report) skipped = report.skipped;
    const issues = report && mask !== 0 ? compare(report.issues, existing).added : [];
    const result = {
      refs: subset,
      status: !merged.ok ? 'conflict' : issues.length ? 'broken' : 'clear',
      issues,
      conflicts: merged.ok ? [] : merged.paths,
      skippedCount: report?.skipped.length ?? 0,
      stats: report?.stats ?? { files: 0, imports: 0 },
    };
    if (report?.skipped.length) coverage.set(result, gaps(report.skipped));
    checked.set(mask, result);
    return result;
  }

  check(0);
  for (const bit of members(all)) check(bit);
  if (candidates.length <= 4) {
    for (let mask = 1; mask < all; mask++) check(mask);
  }
  const full = check(all);
  const targets = occurrences(full.issues);
  const matches = new Map();

  // Only an analyzed tree can give a definite negative answer.
  function observed(result, id) {
    if (!result || result.status === 'conflict') return undefined;
    if (!matches.has(result)) matches.set(result, compare(result.issues, targets).matched);
    if (matches.get(result).has(id)) return true;
    const { file, specifier } = full.issues[id];
    const missed = coverage.get(result)?.get(file);
    if (missed?.has('') || missed?.has(specifier)) return undefined;
    return false;
  }

  function witnesses(id) {
    return [...checked.keys()]
      .filter(mask => observed(checked.get(mask), id))
      .sort((a, b) => checked.get(a).refs.length - checked.get(b).refs.length);
  }

  function isolate() {
    for (const id of full.issues.keys()) {
      if (checked.size >= maxChecks || checked.size === all + 1) break;
      const [start] = witnesses(id);
      reduceWitness(start, mask => observed(check(mask), id));
    }
  }

  // The first failed merge is already cached, as are all preceding prefixes.
  function conflictBit(mask) {
    let prefix = 0;
    for (const bit of members(mask)) {
      prefix |= bit;
      if (!merges.get(prefix).ok) return bit;
    }
  }

  let proposal;
  if (plan) proposal = planQueue({ all, checked, check, maxChecks, strict, conflictBit, isolate });
  else isolate();

  // Reuse evidence from every diagnostic, including checks made for later findings.
  const findings = full.issues.map((issue, id) => {
    const clean = mask => observed(checked.get(mask), id) === false;
    const known = witnesses(id);
    const proven = known.find(mask => members(mask).every(bit => clean(mask ^ bit)));
    const mask = proven ?? known[0];
    const bits = members(mask);
    return {
      issue,
      refs: checked.get(mask).refs,
      verified: proven !== undefined,
      interaction: proven !== undefined && bits.length >= 2 && bits.every(clean),
    };
  });

  return {
    schemaVersion: 1,
    base: resolvedBase,
    candidates,
    baseline,
    checks: [...checked.values()],
    full,
    skipped,
    findings,
    exhaustive: checked.size === all + 1,
    ...(plan ? { plan: proposal } : {}),
  };
}
