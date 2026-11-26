import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { Fence, Lease } from "./domain.ts";

// The grant interval belongs to this epoch. Retire it durably on observed expiry
// or if the wall clock moves behind the grant, including a renewal made during a spike.
async function current(
  tx: StoreTransaction,
  stream: string,
  now: number,
): Promise<Lease | undefined> {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("invalid wall clock");
  const raw = await tx.get("lease", stream);
  if (raw === undefined) return;
  const lease: Lease & { grantedAt?: number } = JSON.parse(raw);
  if (
    lease.expires &&
    (lease.grantedAt === undefined || now < lease.grantedAt || now >= lease.expires)
  ) {
    lease.expires = 0;
    await tx.put("lease", stream, JSON.stringify(lease));
  }
  return lease;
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
  const lease = await current(tx, stream, now);
  if (!lease) return false;
  return (
    fence !== undefined &&
    fence.stream === stream &&
    lease.holder === fence.holder &&
    lease.epoch === fence.epoch &&
    lease.generation === fence.generation &&
    lease.generation === (await generation(tx)) &&
    lease.expires > now
  );
}
/**
 * `standing`: what this engine may do on the store. `writes`: it is the store's coordinator, so
 * it may grant, renew and release leases. `solo`: it also runs in Phase 1's solo mode, the only
 * one in which the lease generation moves (`promote`): a team's log keeps generation 1, its
 * authority's epoch (ADR-0018).
 */
export function leases(
  store: EventStore,
  clock: () => number,
  standing: (tx: StoreTransaction) => Promise<{ writes: boolean; solo: boolean }> = async () => ({
    writes: true,
    solo: true,
  }),
) {
  const grants = async (tx: StoreTransaction) => (await standing(tx)).writes;
  return {
    claim(stream: string, holder: string, ttl: number) {
      return store.transaction(async (tx) => {
        if (!(await grants(tx))) return { ok: false, error: "not-authority" } as const;
        const now = clock();
        const previous = await current(tx, stream, now);
        const gen = await generation(tx);
        if (previous && previous.generation === gen && previous.expires > now)
          return { ok: false, error: "busy" } as const;
        const lease: Lease = {
          stream,
          holder,
          expires: deadline(now, ttl),
          generation: gen,
          epoch: deadline(previous?.epoch ?? 0, 1),
        };
        await tx.put("lease", stream, JSON.stringify({ ...lease, grantedAt: now }));
        return { ok: true, lease } as const;
      });
    },
    renew(fence: Fence, ttl: number) {
      return store.transaction(async (tx) => {
        if (!(await grants(tx))) return { ok: false, error: "not-authority" } as const;
        const now = clock();
        if (!(await permits(tx, fence.stream, fence, now)))
          return { ok: false, error: "stale-fence" } as const;
        const lease = { ...fence, expires: deadline(now, ttl) };
        await tx.put("lease", lease.stream, JSON.stringify({ ...lease, grantedAt: now }));
        return { ok: true, lease } as const;
      });
    },
    /** Gives a current lease back, so the stream can be claimed at once. */
    release(fence: Fence) {
      return store.transaction(async (tx) => {
        if (!(await grants(tx))) return { ok: false, error: "not-authority" } as const;
        const now = clock();
        if (!(await permits(tx, fence.stream, fence, now)))
          return { ok: false, error: "stale-fence" } as const;
        const { stream, holder, epoch, generation } = fence;
        const lease = { stream, holder, epoch, generation, expires: 0, grantedAt: now };
        await tx.put("lease", stream, JSON.stringify(lease));
        return { ok: true } as const;
      });
    },
    /**
     * Phase 1's fencing bump: every lease granted before it stops permitting. Solo mode only.
     * In team mode nothing promotes (Phase 3), and the generation stays what `start` recorded.
     */
    promote() {
      return store.transaction(async (tx) => {
        const { writes, solo } = await standing(tx);
        if (!writes) return { ok: false, error: "not-authority" } as const;
        if (!solo) return { ok: false, error: "not-solo" } as const;
        const gen = deadline(await generation(tx), 1);
        await tx.put("clock", "generation", String(gen));
        return { ok: true, generation: gen } as const;
      });
    },
  };
}
