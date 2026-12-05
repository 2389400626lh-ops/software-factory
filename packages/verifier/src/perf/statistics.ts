// Version 1: SplitMix64, ratio of paired sums, 2,000 bootstrap resamples,
// nearest-rank 2.5th and 97.5th percentiles. Changes require new replay vectors.
export function splitMix64(seed: number) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw new RangeError("invalid benchmark seed");
  let state = BigInt(seed);
  return () => {
    state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n);
    let z = state;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  };
}

export function interleavedOrder(seed: number, reps: number): ("base" | "head")[] {
  if (!Number.isSafeInteger(reps) || reps < 1) throw new RangeError("invalid repetition count");
  const next = splitMix64(seed);
  const order: ("base" | "head")[] = [];
  for (let i = 0; i < reps; i++) {
    if (next() & 1n) order.push("head", "base");
    else order.push("base", "head");
  }
  return order;
}

export type Ticks = { base: number; head: number };
export type Ratio = { numerator: bigint; denominator: bigint };

export function compareRatio(a: Ratio, b: Ratio) {
  const difference = a.numerator * b.denominator - b.numerator * a.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function pairedBootstrap(pairs: readonly Ticks[], reps: number, seed: number) {
  if (pairs.length !== reps || reps < 2 || !Number.isSafeInteger(seed) || seed < 0) return null;
  const ticks = [];
  for (const pair of pairs) {
    if (
      !pair ||
      !Number.isSafeInteger(pair.base) ||
      !Number.isSafeInteger(pair.head) ||
      pair.base <= 0 ||
      pair.head <= 0
    )
      return null;
    ticks.push({ base: BigInt(pair.base), head: BigInt(pair.head) });
  }
  const next = splitMix64(seed);
  const count = BigInt(reps);
  const limit = ((1n << 64n) / count) * count;
  const draws: Ratio[] = [];
  for (let draw = 0; draw < 2000; draw++) {
    let numerator = 0n;
    let denominator = 0n;
    for (let i = 0; i < reps; i++) {
      let word = next();
      while (word >= limit) word = next();
      const pair = ticks[Number(word % count)]!;
      numerator += pair.base;
      denominator += pair.head;
    }
    draws.push({ numerator, denominator });
  }
  draws.sort(compareRatio);
  return { lower: draws[49]!, upper: draws[1949]! };
}
