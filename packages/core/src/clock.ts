import { formatEventId } from "@agentrail/contracts";

// Milliseconds (up to Date's limit), logical counter, ASCII origin tiebreaker.
const pattern = /^(\d{16})-(\d{10})-([A-Za-z0-9][A-Za-z0-9_.-]{0,62})$/;
export function validClock(value: string, node: string) {
  const parts = pattern.exec(value);
  return parts?.[3] === node && Number(parts[1]) <= 8640000000000000;
}
export function tick(node: string, now: number, observed?: string): string {
  formatEventId(node, 1);
  if (!Number.isSafeInteger(now) || now < 0 || now > 8640000000000000)
    throw new RangeError("invalid clock time");
  let wall = now;
  let logical = 0;
  if (observed !== undefined) {
    const parts = pattern.exec(observed);
    if (!parts || !validClock(observed, parts[3] ?? ""))
      throw new RangeError("invalid observed HLC");
    const prior = Number(parts[1]);
    if (prior >= now) {
      wall = prior;
      logical = Number(parts[2]) + 1;
      if (logical === 10000000000) {
        wall++;
        logical = 0;
      }
    }
  }
  if (wall > 8640000000000000) throw new RangeError("HLC exhausted");
  return `${String(wall).padStart(16, "0")}-${String(logical).padStart(10, "0")}-${node}`;
}
