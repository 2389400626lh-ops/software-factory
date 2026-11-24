import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { Fence, Lease } from "./domain.ts";

async function current(tx: StoreTransaction, stream: string): Promise<Lease | undefined> {
  const raw = await tx.get("lease", stream);
  return raw === undefined ? undefined : JSON.parse(raw);
}
// Once this store observes an expiry, a backward wall-clock step must not
// revive the lease. Keep this watermark across process restarts.
async function leaseTime(tx: StoreTransaction, wall: number) {
  if (!Number.isSafeInteger(wall) || wall < 0) throw new RangeError("invalid wall clock");
  const previous = Number((await tx.get("clock", "lease-time")) ?? 0);
  if (wall <= previous) return previous;
  await tx.put("clock", "lease-time", String(wall));
  return wall;
}
async function generation(tx: StoreTransaction) {
  return Number((await tx.get("clock", "generation")) ?? 1);
}
export function deadline(now: number, ttl: number) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(now + ttl))
    throw new RangeError("invalid duration");
  return now + ttl;
}
export async function permits(
  tx: StoreTransaction,
  stream: string,
  fence: Fence | undefined,
  now: number,
) {
  const lease = await current(tx, stream);
  if (!lease) return !fence;
  return (
    fence !== undefined &&
    fence.stream === stream &&
    lease.holder === fence.holder &&
    lease.epoch === fence.epoch &&
    lease.generation === fence.generation &&
    lease.generation === (await generation(tx)) &&
    lease.expires > (await leaseTime(tx, now))
  );
}
export function leases(store: EventStore, clock: () => number) {
  return {
    claim(stream: string, holder: string, ttl: number) {
      return store.transaction(async (tx) => {
        const previous = await current(tx, stream);
        const gen = await generation(tx);
        const now = await leaseTime(tx, clock());
        if (previous && previous.generation === gen && previous.expires > now)
          return { ok: false, error: "busy" } as const;
        const lease: Lease = {
          stream,
          holder,
          expires: deadline(now, ttl),
          generation: gen,
          epoch: deadline(previous?.epoch ?? 0, 1),
        };
        await tx.put("lease", stream, JSON.stringify(lease));
        return { ok: true, lease } as const;
      });
    },
    renew(fence: Fence, ttl: number) {
      return store.transaction(async (tx) => {
        const now = await leaseTime(tx, clock());
        if (!(await permits(tx, fence.stream, fence, now)))
          return { ok: false, error: "stale-fence" } as const;
        const lease = { ...fence, expires: deadline(now, ttl) };
        await tx.put("lease", lease.stream, JSON.stringify(lease));
        return { ok: true, lease } as const;
      });
    },
    promote() {
      return store.transaction(async (tx) => {
        const gen = deadline(await generation(tx), 1);
        await tx.put("clock", "generation", String(gen));
        return gen;
      });
    },
  };
}
