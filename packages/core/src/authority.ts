/**
 * A store's one authority record (ADR-0018). A coordinator's store holds the authority its
 * `start` commit carries; a replica's holds the one it follows. The record is written once and
 * the role never changes, so a replica's copy can't start writing and a coordinator's store
 * can't be turned into a copy of another.
 *
 * Phase 3: this is all the authority Phase 2 has. One coordinator writes a team's log, for good;
 * replicas never promote. Handoff, retirement, recovery and epochs that change hands come with
 * promotion.
 */
import type { NodeId } from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import type { AuthorityState, Baseline, CoordinatorAuthority } from "./commit.ts";

export type Identity = { coordinator: NodeId; key: string };
export type Stored =
  | {
      role: "coordinator";
      /** As the `start` commit carries it. */
      authority: CoordinatorAuthority;
      baseline: Baseline;
      /** The transport identity, when the store was first given one after its `start`. */
      identity?: Identity;
    }
  | {
      role: "replica";
      following?: CoordinatorAuthority;
      /** Set once the `start` commit is held. */
      baseline?: Baseline;
      /** What the legacy commits ingested so far carried. */
      legacy: Baseline;
    };

export type Self = {
  /** The engine's node id. */
  node: NodeId;
  role: "coordinator" | "replica";
  /** The coordinator's transport identity (team mode). Absent in solo mode. */
  identity?: Identity;
};

export async function storedRole(tx: StoreTransaction): Promise<Stored | undefined> {
  const raw = await tx.get("authority", "role");
  return raw === undefined ? undefined : JSON.parse(raw);
}
export const storeRole = (tx: StoreTransaction, record: Stored) =>
  tx.put("authority", "role", JSON.stringify(record));

const generation = async (tx: StoreTransaction) =>
  Number((await tx.get("clock", "generation")) ?? 1);

/** A solo `start` names the writer as coordinator, with no key. */
const named = ({ coordinator, key, writer }: CoordinatorAuthority): Identity | undefined =>
  key === "" && coordinator === writer ? undefined : { coordinator, key };

/** The authority a new store's `start` commit carries. */
export const initial = (self: Self): CoordinatorAuthority => ({
  epoch: 1,
  coordinator: self.identity?.coordinator ?? self.node,
  writer: self.node,
  key: self.identity?.key ?? "",
  how: "initial",
});

/**
 * Whether this engine may write the store, and what it is. An engine may write a coordinator's
 * store (or a new one, unless it is a replica) when it was started under the identity the store
 * is bound to. A store copied to another machine and started there as coordinator fails that
 * check: it would be a second writer. So does an engine started under no identity at all (the
 * solo entry point) on a store a team's coordinator is bound to: once bound, every writer names
 * the bound identity. A store that was never bound is solo, and any engine on it writes, as in
 * Phase 1.
 *
 * `bound`: the store or the engine names a coordinator identity (team mode).
 */
export async function standing(
  tx: StoreTransaction,
  self: Self,
): Promise<{ writes: boolean; bound: boolean; state: AuthorityState }> {
  const stored = await storedRole(tx);
  if (stored?.role === "replica")
    return {
      writes: false,
      bound: true,
      state: { state: "replica", ...(stored.following ? { following: stored.following } : {}) },
    };
  const held = stored && (stored.identity ?? named(stored.authority));
  const foreign =
    held !== undefined &&
    (held.coordinator !== self.identity?.coordinator || held.key !== self.identity.key);
  const bound = held !== undefined || self.identity !== undefined;
  if (foreign || self.role === "replica")
    return { writes: false, bound, state: { state: "replica" } };
  const authority = stored?.authority ?? initial(self);
  return {
    writes: true,
    bound,
    state: {
      state: "coordinator",
      authority: { ...authority, ...(held ?? self.identity), epoch: await generation(tx) },
    },
  };
}

/**
 * A replica's check of the authority a page carries: the same writer and key pass, anything else
 * is a conflict. Before the replica holds a commit it follows nothing, and the first authority
 * it is given binds it, so the legacy commits before `start` have a writer to be checked against.
 */
export async function follow(tx: StoreTransaction, self: Self, authority: CoordinatorAuthority) {
  const stored = await storedRole(tx);
  if (stored?.role === "coordinator" || (!stored && self.role !== "replica"))
    return { ok: false, error: "not-replica" } as const;
  const now = stored?.following;
  if (
    now &&
    (now.writer !== authority.writer ||
      now.key !== authority.key ||
      now.coordinator !== authority.coordinator)
  )
    return { ok: false, error: "conflict" } as const;
  if (!now)
    await storeRole(tx, {
      role: "replica",
      following: authority,
      legacy: stored?.legacy ?? { events: 0, receipts: 0, rows: 0 },
    });
  return { ok: true, epoch: authority.epoch } as const;
}
