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
import { journal, PHASE1_SCHEMA, type StoreTransaction } from "@agentrail/store";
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

/**
 * Whether the store holds anything a log is made of: an event or a commit, or, where the store
 * can list them, a receipt, a lease or a queue row still pending. With no authority record, that
 * is history nobody on this store accounts for yet: a Phase 1 store's, before its migration.
 */
export async function populated(tx: StoreTransaction) {
  if ((await journal(tx).head()) || (await tx.historyPage(0, 1)).length > 0) return true;
  for (const bucket of ["receipt", "lease"] as const)
    if (((await tx.entries?.(bucket)) ?? []).length > 0) return true;
  return ((await tx.pending?.()) ?? []).length > 0;
}

/**
 * A replica's first write to a store with no authority record: its own record. Only an empty
 * store is given one (`populated`): a store that holds anything is the only copy of some
 * history, a coordinator's to migrate, and a replica's store is disposable. A store Phase 1
 * created and left empty moves to this version's schema in the same transaction, so a Phase 1
 * binary never opens what a replica writes, and no store is activated without becoming one.
 *
 * A store version 1 created may still hold projection rows in that version's layout, waiting to
 * be converted. On an empty store no event made them, so they say nothing: they are dropped
 * here, and the rows this replica writes are in this version's layout from the first.
 */
export async function adopt(tx: StoreTransaction, record: Stored & { role: "replica" }) {
  if ((await tx.schema?.()) === PHASE1_SCHEMA) await tx.activateJournal?.();
  if ((await tx.get("clock", "legacy-projections")) === "pending") {
    for (const { key } of await tx.projectionRows()) await tx.removeProjection(key);
    await tx.put("clock", "legacy-projections", "done");
  }
  await storeRole(tx, record);
}

/**
 * A team's log starts at epoch 1 and stays there, and the epoch is the lease generation
 * (ADR-0018). A store promoted in solo mode has a higher generation, with leases granted under
 * it, while its `start` commit (written already, or by the migration) says epoch 1. Binding it
 * to a team would have the coordinator advertise one epoch and its journal record another, so a
 * team's coordinator refuses the store instead.
 *
 * A store that is bound already is held to the same: nothing in this version moves a bound
 * store's generation (`promote` is solo mode's), so one above 1 was bound when it should have
 * been refused, and its coordinator would advertise an epoch its log never started. The
 * generation, when either is so, and whether the store is `bound`.
 */
export async function promoted(tx: StoreTransaction, self: Self, stored: Stored | undefined) {
  if (self.role === "replica" || self.identity === undefined) return undefined;
  if (stored?.role === "replica") return undefined;
  const now = await generation(tx);
  if (now <= 1) return undefined;
  const bound = stored !== undefined && (stored.identity ?? named(stored.authority)) !== undefined;
  return { generation: now, bound };
}

/**
 * A team's coordinator was started on a store whose lease generation is above 1: one solo mode
 * promoted, or (`bound`) one that is bound to a team's coordinator all the same. Nothing was
 * written.
 */
export class PromotedStore extends Error {
  readonly generation: number;
  readonly bound: boolean;
  constructor(generation: number, bound = false) {
    super(
      bound
        ? `this store is bound to a team's coordinator, and its lease generation is ${generation}: a team's log starts and stays at epoch 1, so its coordinator would advertise an epoch the log never started. No engine of this version leaves a store so, and none writes it. Start the team's coordinator on a new store.`
        : `this store was promoted in solo mode (its lease generation is ${generation}), and a team's log starts and stays at epoch 1: it can't become a team coordinator's store. Keep running it in solo mode, or start the team's coordinator on a new store.`,
    );
    this.name = "PromotedStore";
    this.generation = generation;
    this.bound = bound;
  }
}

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
  // A team's coordinator on a store above generation 1: it is refused (`promoted`).
  if (foreign || self.role === "replica" || (await promoted(tx, self, stored)) !== undefined)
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
 * `populated`: the store has no authority record and isn't empty, so it is never bound.
 */
export async function follow(tx: StoreTransaction, self: Self, authority: CoordinatorAuthority) {
  const stored = await storedRole(tx);
  if (stored?.role === "coordinator" || (!stored && self.role !== "replica"))
    return { ok: false, error: "not-replica" } as const;
  if (!stored && (await populated(tx))) return { ok: false, error: "populated" } as const;
  const now = stored?.following;
  if (
    now &&
    (now.writer !== authority.writer ||
      now.key !== authority.key ||
      now.coordinator !== authority.coordinator)
  )
    return { ok: false, error: "conflict" } as const;
  if (!now) {
    const legacy = stored?.legacy ?? { events: 0, receipts: 0, rows: 0 };
    await (stored ? storeRole : adopt)(tx, { role: "replica", following: authority, legacy });
  }
  return { ok: true, epoch: authority.epoch } as const;
}
