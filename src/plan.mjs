// Drop later refs first. Each layer is lazy, even when its size dwarfs the budget.
function* layer(mask, bits, count) {
  if (!count) {
    yield mask;
    return;
  }
  for (let i = count - 1; i < bits.length; i++) {
    yield* layer(mask ^ bits[i], bits.slice(0, i), count - 1);
  }
}

export function planQueue({ all, checked, check, maxChecks, strict, conflictBit, isolate }) {
  const full = checked.get(all);
  const refs = full.refs;
  const n = refs.length;
  const bits = refs.map((_, i) => 1 << i).reverse();
  const eligible = result => result.refs.length > 0 && result.status === 'clear' &&
    result.stats.files > 0 && (!strict || result.skippedCount === 0);

  // Single removals also give isolation smaller starting witnesses. If even
  // these cannot all fit, prioritize the failed merge and failing singles.
  if (n > 4 && !eligible(full)) {
    const blocked = full.status === 'conflict' ? conflictBit(all) : 0;
    const priority = bit => bit === blocked ? 2 : Number(!eligible(checked.get(bit)));
    for (const bit of bits.toSorted((a, b) => priority(b) - priority(a))) {
      if (!check(all ^ bit)) break;
    }
  }
  isolate();

  // Count untested selections by cardinality, independently of search order.
  const missing = [1];
  for (let k = 1; k <= n; k++) missing.push(missing[k - 1] * (n - k + 1) / k);
  const best = [];
  let largest = 0;

  function rank(a, b) {
    // At equal coverage, prefer keeping the first ref on which the masks differ.
    const first = (a ^ b) & -(a ^ b);
    return checked.get(a).skippedCount - checked.get(b).skippedCount || (b & first) - (a & first);
  }

  function record(mask, result) {
    const size = result.refs.length;
    missing[size]--;
    if (size < largest || !eligible(result)) return;
    if (size > largest) best.length = 0;
    largest = size;
    best.push(mask);
    best.sort(rank);
    if (best.length > 3) best.pop();
  }

  for (const [mask, result] of checked) record(mask, result);
  function probe(mask) {
    if (checked.has(mask)) return checked.get(mask);
    const result = check(mask);
    if (result) record(mask, result);
    return result;
  }

  // These signals only prioritize probes. A later merge can repair a broken tree,
  // and a second conflict can hide behind the first, even on the very same path.
  function improves(mask, trial) {
    const before = checked.get(mask);
    const after = checked.get(trial);
    if (before.status === 'conflict') return after.status !== 'conflict' || conflictBit(trial) > conflictBit(mask);
    if (after.status === 'conflict') return false;
    if (before.issues.length) return after.issues.length < before.issues.length;
    return after.status === 'clear' && after.stats.files > 0 && (!before.stats.files || after.skippedCount < before.skippedCount);
  }

  // When the next layer cannot fit, also try one path past independent blockers
  // rather than spending every remaining check on unrelated pairs of removals.
  function descend(preferred) {
    const order = [...preferred, ...bits.filter(bit => !preferred.has(bit))];
    let mask = all;
    for (let size = n; size > largest + 1 && checked.size < maxChecks; size--) {
      if (checked.get(mask).status === 'conflict') {
        const bit = conflictBit(mask);
        preferred.add(bit);
        mask ^= bit;
        probe(mask);
      } else {
        const drop = order.find(bit => (mask & bit) && probe(mask ^ bit) && improves(mask, mask ^ bit));
        if (!drop) return;
        preferred.add(drop);
        mask ^= drop;
      }
    }
  }

  function scan(candidates, size) {
    let clean = 0;
    for (const mask of layer(all, candidates, n - size)) {
      const result = probe(mask);
      if (!result) break;
      // The generator visits ties in input priority order.
      if (eligible(result) && !result.skippedCount) clean++;
      if (clean === 3) break;
    }
  }

  for (let size = n - 2; size > 0 && size >= largest && checked.size < maxChecks; size--) {
    if (!missing[size]) continue;
    if (missing[size] > maxChecks - checked.size) {
      const preferred = new Set(bits.filter(bit => improves(all, all ^ bit) || !eligible(checked.get(bit))));
      if (largest < size) descend(preferred);
      scan(bits.filter(bit => preferred.has(bit)), size);
      // No need to spend the remaining budget on speculative equal-size ties.
      if (largest === size) break;
    }
    scan(bits, size);
  }

  return {
    optimal: missing.slice(largest + 1).every(count => count === 0),
    options: best.map(mask => ({
      keep: checked.get(mask).refs,
      defer: refs.filter((_, i) => !(mask & (1 << i))),
      skippedCount: checked.get(mask).skippedCount,
    })),
  };
}
