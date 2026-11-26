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
  return (await holding(tx, stream, fence, now)) !== undefined;
}
/** The stream's lease, when `fence` names it and it permits now; undefined otherwise. */
async function holding(
  tx: StoreTransaction,
  stream: string,
  fence: Fence | undefined,
  now: number,
): Promise<Lease | undefined> {
  const lease = await current(tx, stream, now);
  if (
    !lease ||
    fence === undefined ||
    fence.stream !== stream ||
    lease.holder !== fence.holder ||
    lease.epoch !== fence.epoch ||
    lease.generation !== fence.generation ||
    lease.generation !== (await generation(tx)) ||
    !(lease.expires > now)
  )
    return undefined;
  const { stream: s, holder, epoch, generation: g, expires } = lease;
  return { stream: s, holder, epoch, generation: g, expires };
}
/**
 * What a caller checks in the same transaction that renews or confirms a lease, after writer
 * authority and the fence: whether what the lease was granted for still stands (a run's attempt,
 * say). Undefined: it does. A string: why not, answered as `{ ok: false, error: "refused" }`.
 */
export type LeaseCheck = (tx: StoreTransaction) => Promise<string | undefined>;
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
    /**
     * Renews a current lease, never moving its expiry earlier (P2-F27): the later of the expiry
     * it has and `ttl` from now, so a renewal with less time (a replayed claim's, a slow caller's)
     * can't undo one that gave more. `check` runs in the same transaction, after the fence.
     */
    renew(fence: Fence, ttl: number, check?: LeaseCheck) {
      return store.transaction(async (tx) => {
        if (!(await grants(tx))) return { ok: false, error: "not-authority" } as const;
        const now = clock();
        const held = await holding(tx, fence.stream, fence, now);
        if (!held) return { ok: false, error: "stale-fence" } as const;
        const reason = await check?.(tx);
        if (reason !== undefined) return { ok: false, error: "refused", reason } as const;
        const lease = { ...fence, expires: Math.max(held.expires, deadline(now, ttl)) };
        await tx.put("lease", lease.stream, JSON.stringify({ ...lease, grantedAt: now }));
        return { ok: true, lease } as const;
      });
    },
    /**
     * Reads a current lease without renewing it (P2-F27): under writer authority, the fence (the
     * same holder, epoch and generation) and `check`, in one transaction. A replayed claim's
     * confirmation reads the lease so, and so can never move its expiry.
     */
    confirm(fence: Fence, check?: LeaseCheck) {
      return store.transaction(async (tx) => {
        if (!(await grants(tx))) return { ok: false, error: "not-authority" } as const;
        const held = await holding(tx, fence.stream, fence, clock());
        if (!held) return { ok: false, error: "stale-fence" } as const;
        const reason = await check?.(tx);
        if (reason !== undefined) return { ok: false, error: "refused", reason } as const;
        return { ok: true, lease: { ...fence, expires: held.expires } } as const;
      });
    },
    /**
     * Runs `work` in one transaction only while this node may grant leases, its writer authority
     * checked in that transaction (P2-F27): what a coordinator records of the access it opens for
     * a lease, before it asks an adapter, so the node that may write the store can reconcile it.
     */
    under<T>(work: (tx: StoreTransaction) => Promise<T>) {
      return store.transaction(async (tx) => {
        if (!(await grants(tx))) return { ok: false, error: "not-authority" } as const;
        return { ok: true, value: await work(tx) } as const;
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
