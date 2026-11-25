const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/** A schema `Duration` (`10m`, `8h`, `7d`) in milliseconds, or null when it is malformed. */
export function durationMs(duration: string): number | null {
  const match = /^([1-9][0-9]*)(s|m|h|d|w)$/.exec(duration);
  if (!match) return null;
  const value = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  return Number.isSafeInteger(value) ? value : null;
}
