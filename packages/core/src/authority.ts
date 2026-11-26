/**
 * A store's role: a coordinator's store, which its engines write, or a replica's, which only
 * ingests the commits of the coordinator it follows. The role is recorded in the store the first
 * time either happens and never changes, so a replica's copy can't start writing and a
 * coordinator's store can't be turned into a copy of another.
 *
 * Phase 3: this is all the authority Phase 2 has. One coordinator writes a team's log, for good;
 * replicas never promote. Handoff, retirement, recovery, epochs that change hands and writer ids
 * per tenure (ADR-0018) come with promotion.
 */
import type { NodeId } from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import type { AuthorityState, CoordinatorAuthority } from "./commit.ts";

type Stored =
  /** `coordinator`: the transport identity it was first started under, when it was given one. */
  | { role: "coordinator"; coordinator?: NodeId; key?: string }
  | { role: "replica"; following?: CoordinatorAuthority };

export type Self = {
  /** The engine's node id: the writer id of its events and commits. */
  node: NodeId;
  role: "coordinator" | "replica";
  /** The coordinator's transport identity (team mode). Absent in solo mode. */
  identity?: { coordinator: NodeId; key: string };
};

export async function storedRole(tx: StoreTransaction): Promise<Stored | undefined> {
  const raw = await tx.get("authority", "role");
  return raw === undefined ? undefined : JSON.parse(raw);
}

const generation = async (tx: StoreTransaction) =>
  Number((await tx.get("clock", "generation")) ?? 1);

/**
 * Whether this engine may write the store, and what it is. An engine may write when the store is
 * a coordinator's (or new, and the engine isn't a replica) and, when both the store and the
 * engine name a coordinator identity, they name the same one. A store copied to another machine
 * and started there as coordinator fails that check: it would be a second writer.
 */
export async function standing(
  tx: StoreTransaction,
  self: Self,
): Promise<{ writes: boolean; state: AuthorityState }> {
  const stored = await storedRole(tx);
  if (stored?.role === "replica")
    return {
      writes: false,
      state: { state: "replica", ...(stored.following ? { following: stored.following } : {}) },
    };
  // The store names one coordinator identity and this engine was started under another.
  const foreign =
    stored?.coordinator !== undefined &&
    self.identity !== undefined &&
    (stored.coordinator !== self.identity.coordinator || stored.key !== self.identity.key);
  if (foreign || self.role === "replica") return { writes: false, state: { state: "replica" } };
  return {
    writes: true,
    state: {
      state: "coordinator",
      authority: {
        epoch: await generation(tx),
        coordinator: self.identity?.coordinator ?? stored?.coordinator ?? self.node,
        writer: self.node,
        key: self.identity?.key ?? stored?.key ?? "",
        how: "initial",
      },
    },
  };
}

/** Records that this store is a coordinator's, with its identity once one is known. */
export async function claimStore(tx: StoreTransaction, self: Self) {
  const stored = await storedRole(tx);
  if (stored?.role === "replica") throw new Error("a replica's store can't be written locally");
  if (stored && (stored.coordinator !== undefined || !self.identity)) return;
  const record: Stored = { role: "coordinator", ...self.identity };
  await tx.put("authority", "role", JSON.stringify(record));
}

/**
 * Makes the store a replica of `authority`'s coordinator. A replica follows one coordinator for
 * good: the same coordinator (by identity and key) may be followed again at the same epoch or a
 * later one; another is a conflict a person must resolve, by starting from an empty store.
 */
export async function follow(tx: StoreTransaction, self: Self, authority: CoordinatorAuthority) {
  const stored = await storedRole(tx);
  if (stored?.role === "coordinator" || (!stored && self.role !== "replica"))
    return { ok: false, error: "not-replica" } as const;
  const now = stored?.following;
  if (now && (now.coordinator !== authority.coordinator || now.key !== authority.key))
    return { ok: false, error: "conflict" } as const;
  if (now && authority.epoch < now.epoch) return { ok: false, error: "stale-epoch" } as const;
  const record: Stored = { role: "replica", following: authority };
  await tx.put("authority", "role", JSON.stringify(record));
  return { ok: true, epoch: authority.epoch } as const;
}
