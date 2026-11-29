import { isDeepStrictEqual } from "node:util";
import type {
  ArtifactTombstonedV2Payload,
  EventEnvelope,
  Principal,
  Sha256,
} from "@agentrail/contracts";
import { journal, type StoreTransaction } from "@agentrail/store";
import { storedRole, storeRole } from "./authority.ts";
import {
  type AuthorityChange,
  COMMIT_LIMITS,
  type CommitRef,
  type CoordinatorAuthority,
  isReservedWriterId,
  mintWriterId,
  type OperatorFence,
  type Successor,
} from "./commit.ts";
import { captureAcceptedPushes } from "./head-evidence.ts";
import { commitRef, extendLineage, sameTip } from "./lineage.ts";
import { appendCommit, freshClock, head, orderedCommits, verifyJournal } from "./log.ts";

type Transfer = { epoch: number; operation: string; successor: Successor; checkpoint: CommitRef };
type Final = { epoch: number; final: CommitRef; inFlight: string[] };
export type MissingBlobHold = { runId: string; missing: Sha256[] };

export async function requireFullStore(tx: StoreTransaction) {
  if ((await tx.get("authority", "store-kind")) === "filtered/v1")
    throw new Error("filtered store cannot hold authority");
}
export async function transitionSchema(tx: StoreTransaction) {
  await requireFullStore(tx);
  if (!tx.activatePromotion) throw new Error("store cannot fence earlier writers");
  await tx.activatePromotion();
}
async function checkNamespace(tx: StoreTransaction, epoch: number, target: Successor) {
  if (isReservedWriterId(target.node) || (await journal(tx).last(mintWriterId(epoch, target.key))))
    throw new Error("writer namespace conflict");
  for await (const commit of orderedCommits(tx)) {
    if (commit.authority?.kind === "promote") break;
    if (
      isReservedWriterId(commit.writer) ||
      commit.events.some(
        (e) =>
          isReservedWriterId(e.node) ||
          (e.type === "node.joined" && isReservedWriterId((e.payload as { node: string }).node)),
      )
    )
      throw new Error("legacy writer namespace conflict");
  }
}
async function metadata(
  tx: StoreTransaction,
  writer: string,
  authority: AuthorityChange,
  now: number,
) {
  return commitRef(
    await appendCommit(
      tx,
      { writer, hlc: await freshClock(tx, writer, now), events: [], authority },
      COMMIT_LIMITS.commitBytes,
    ),
  );
}

/** Called only by the owner adapter after matching the independently configured peer binding. */
export async function beginHandoff(
  tx: StoreTransaction,
  r: Transfer,
  local: Successor,
  now = Date.now(),
) {
  await requireFullStore(tx);
  const stored = await storedRole(tx);
  if (stored?.role !== "coordinator") throw new Error("not_coordinator");
  const binding = stored.identity ?? stored.authority;
  if (
    binding.coordinator !== local.node ||
    !local.key ||
    binding.key !== local.key ||
    binding.key === r.successor.key ||
    stored.authority.epoch !== r.epoch
  )
    throw new Error("epoch_conflict");
  const key = "handoff:" + r.operation;
  const record = await tx.get("authority", key);
  if (record) {
    const held = JSON.parse(record) as {
      successor: Successor;
      epoch: number;
      canceled?: boolean;
      result?: Final;
    };
    if (held.canceled) throw new Error("handoff_canceled");
    if (held.epoch !== r.epoch || !isDeepStrictEqual(held.successor, r.successor))
      throw new Error("epoch_conflict");
    return held.result;
  }
  if (stored.lifecycle) throw new Error("not_coordinator");
  const appointed = await tx.get("authority", "standby");
  if (appointed && !isDeepStrictEqual(JSON.parse(appointed), r.successor))
    throw new Error("epoch_conflict");
  if (!sameTip(r.checkpoint, await head(tx))) throw new Error("standby_not_ready");
  await checkNamespace(tx, r.epoch + 1, r.successor);
  await verifyJournal(tx);
  await transitionSchema(tx);
  await captureAcceptedPushes(tx, now);
  await tx.put("authority", key, JSON.stringify({ ...r, startedAt: now }));
  await tx.put("authority", "operation", r.operation);
  await storeRole(tx, { ...stored, lifecycle: { state: "handing_off", successor: r.successor } });
}
export async function cancelHandoff(tx: StoreTransaction, operation: string) {
  const stored = await storedRole(tx);
  if (
    stored?.role !== "coordinator" ||
    stored.lifecycle?.state !== "handing_off" ||
    (await tx.get("authority", "operation")) !== operation
  )
    throw new Error("not_coordinator");
  if (!tx.entries) throw new Error("store cannot enumerate lease fences");
  for (const { key, value } of await tx.entries("lease")) {
    const lease = JSON.parse(value);
    if (lease?.stream === key && lease.generation === stored.authority.epoch && lease.expires)
      await tx.put("lease", key, JSON.stringify({ ...lease, expires: 0 }));
  }
  await tx.put("authority", "handoff:" + operation, JSON.stringify({ canceled: true }));
  const { lifecycle: _, ...active } = stored;
  await storeRole(tx, active);
}
export async function sealHandoff(
  tx: StoreTransaction,
  r: Transfer,
  local: Successor,
  inFlight: string[],
  now: number,
) {
  const done = await beginHandoff(tx, r, local, now);
  if (done) return done;
  const stored = await storedRole(tx);
  if (
    stored?.role !== "coordinator" ||
    stored.lifecycle?.state !== "handing_off" ||
    (await tx.get("authority", "operation")) !== r.operation
  )
    throw new Error("epoch_conflict");
  if (!sameTip(r.checkpoint, await head(tx))) throw new Error("standby_not_ready");
  const prior: string[] = JSON.parse((await tx.get("authority", "effect-holds")) ?? "[]");
  if (!tx.pending) throw new Error("store cannot inventory pending effects");
  const attempted: string[] = [];
  for (const row of await tx.pending()) {
    if (row.kind === "effect" && (await tx.get("attempt", row.key))) attempted.push(row.key);
  }
  const keys = [...new Set([...prior, ...inFlight, ...attempted])].sort();
  const final = await metadata(
    tx,
    stored.authority.writer,
    { kind: "retire", epoch: r.epoch, successor: r.successor, inFlight: keys },
    now,
  );
  const result = { epoch: r.epoch, final, inFlight: keys };
  await storeRole(tx, { ...stored, lifecycle: { state: "retired", successor: r.successor } });
  await tx.put("authority", "handoff:" + r.operation, JSON.stringify({ ...r, result }));
  return result;
}

export async function promoteIn(
  tx: StoreTransaction,
  input: {
    target: Successor;
    adopted: CommitRef;
    epoch: number;
    now: number;
    fence?: OperatorFence;
    missing: MissingBlobHold[];
    allowMissingBlobs?: boolean;
  },
) {
  await requireFullStore(tx);
  const { target, epoch, adopted, fence, now, missing } = input;
  const stored = await storedRole(tx);
  if (
    stored?.role === "coordinator" &&
    stored.authority.how !== "initial" &&
    stored.authority.epoch === epoch &&
    stored.authority.key === target.key &&
    stored.authority.coordinator === target.node &&
    sameTip(stored.authority.adopted, adopted)
  )
    return stored.authority;
  if (stored?.role !== "replica" || !stored.baseline || !sameTip(adopted, await head(tx)))
    throw new Error("standby_not_ready");
  if (missing.length && !(fence && input.allowMissingBlobs)) throw new Error("standby_not_ready");
  const prefix = await verifyJournal(tx);
  if (
    !stored.following ||
    stored.following.epoch !== prefix.authority.epoch ||
    (stored.source && stored.source.epoch > prefix.authority.epoch) ||
    (prefix.authority.key && !isDeepStrictEqual(prefix.authority, stored.following)) ||
    target.key === stored.following.key ||
    !isDeepStrictEqual(prefix.baseline, stored.baseline)
  )
    throw new Error("epoch_conflict");
  await checkNamespace(tx, epoch, target);
  const writer = mintWriterId(epoch, target.key);
  const authority: Exclude<CoordinatorAuthority, { how: "initial" }> = {
    epoch,
    writer,
    key: target.key,
    coordinator: target.node,
    adopted,
    ...(fence ? { how: "recovery", fencedBy: fence } : { how: "handoff" }),
  };
  await transitionSchema(tx);
  const commit = await appendCommit(
    tx,
    {
      writer,
      events: [],
      hlc: await freshClock(tx, writer, now),
      authority: { kind: "promote", authority },
    },
    COMMIT_LIMITS.commitBytes,
  );
  extendLineage(prefix, commit);
  if (!tx.pending) throw new Error("store cannot inventory pending effects");
  const effects = (await tx.pending()).filter((row) => row.kind === "effect");
  // Include unattempted rows. The missing suffix may have delivered any of them.
  const last = await journal(tx).find(adopted.writer, adopted.seq);
  const before = JSON.parse((await journal(tx).body(last!.position))!);
  const holds = fence ? effects.map((row) => row.key) : (before.authority.inFlight as string[]);
  await tx.put("authority", "effect-holds", JSON.stringify(holds));
  await tx.put("authority", "missing-blobs", JSON.stringify(missing));
  await tx.put("clock", "generation", String(epoch));
  await storeRole(tx, {
    role: "coordinator",
    authority,
    baseline: prefix.baseline,
    ...(fence ? { lifecycle: { state: "recovering" as const } } : {}),
  });
  return authority;
}
/** Legacy expirations cover a digest globally. Version two expires a single journal reference. */
export function tombstoneKey(event: Pick<EventEnvelope, "stream" | "typeVersion" | "payload">) {
  if (event.typeVersion === 1) return JSON.stringify([1, (event.payload as { hash: Sha256 }).hash]);
  if (event.typeVersion !== 2) throw Error("unknown tombstone version");
  const p = event.payload as ArtifactTombstonedV2Payload;
  return JSON.stringify([2, event.stream, p.refEvent, p.sha256]);
}
export async function resumeIn(
  tx: StoreTransaction,
  target: Successor,
  by: Principal,
  reviewed: readonly string[] | undefined,
  now: number,
) {
  const stored = await storedRole(tx);
  if (
    stored?.role !== "coordinator" ||
    stored.authority.how !== "recovery" ||
    stored.authority.key !== target.key ||
    stored.authority.coordinator !== target.node
  )
    throw new Error("not_coordinator");
  if (!stored.lifecycle) return;
  if (stored.lifecycle.state !== "recovering") throw new Error("not_coordinator");
  const holds: string[] = JSON.parse((await tx.get("authority", "effect-holds")) ?? "[]");
  const verified = new Set(reviewed);
  const prefix = `review:${stored.authority.epoch}:`;
  for (const { key } of (await tx.entries?.("authority")) ?? [])
    if (key.startsWith(prefix)) verified.add(key.slice(prefix.length));
  for (const key of holds) {
    if (
      !verified.has(key) &&
      !(await tx.get("authority", `review:${stored.authority.epoch}:${key}`))
    )
      throw new Error("pending effect review incomplete");
    verified.add(key);
  }
  await tx.put("authority", "reviewed", JSON.stringify({ by, reviewed: [...verified], at: now }));
  const dead = new Set(
    (await tx.history()).filter((e) => e.type === "artifact.tombstoned").map(tombstoneKey),
  );
  for (const { value } of (await tx.entries?.("orphan")) ?? []) {
    const archive = JSON.parse(value) as { tombstones: EventEnvelope[] };
    for (const event of archive.tombstones) {
      const ref = tombstoneKey(event);
      if (
        !dead.has(ref) &&
        (await tx.get("authority", `tombstone:${stored.authority.epoch}:${ref}`)) !==
          "not_applicable"
      )
        throw new Error("quarantined tombstones require reconciliation");
    }
  }
  await metadata(tx, stored.authority.writer, { kind: "resume", by }, now);
  const { lifecycle: _, ...active } = stored;
  await storeRole(tx, active);
}

export async function missingBlobHolds(tx: StoreTransaction): Promise<MissingBlobHold[]> {
  return JSON.parse((await tx.get("authority", "missing-blobs")) ?? "[]");
}

export async function missingForStream(tx: StoreTransaction, stream: string) {
  const holds = await missingBlobHolds(tx);
  return holds.some(
    (h) =>
      h.runId === "*" || stream === "run:" + h.runId || stream.startsWith("run:" + h.runId + "/"),
  );
}
export async function repairMissing(
  tx: StoreTransaction,
  verify: (hash: Sha256) => Promise<boolean>,
) {
  const held = await missingBlobHolds(tx);
  const remaining: MissingBlobHold[] = [];
  for (const hold of held) {
    const missing = [];
    for (const hash of hold.missing) if (!(await verify(hash))) missing.push(hash);
    if (missing.length) remaining.push({ ...hold, missing });
  }
  await tx.put("authority", "missing-blobs", JSON.stringify(remaining));
  return remaining;
}

export async function pendingReview(tx: StoreTransaction) {
  if (!tx.pending) throw new Error("pending queue is unavailable");
  const holds: string[] = JSON.parse((await tx.get("authority", "effect-holds")) ?? "[]");
  const role = await storedRole(tx);
  const epoch = role?.role === "coordinator" ? role.authority.epoch : undefined;
  return Promise.all(
    (await tx.pending())
      .filter((row) => row.kind === "effect")
      .map(async (row) => {
        const { effectKey, stream } = JSON.parse(row.body) as import("./domain.ts").Effect;
        const review = epoch && (await tx.get("authority", `review:${epoch}:${row.key}`));
        return {
          key: row.key,
          effectKey,
          stream,
          held: holds.includes(row.key) || (!!effectKey && holds.includes(effectKey)),
          ...(review && { review: JSON.parse(review) }),
          attempts: JSON.parse(
            (await tx.get("attempt", row.key)) ?? "[]",
          ) as import("./commit.ts").EffectAttempt[],
        };
      }),
  );
}

/** Activate the writer namespace and start recording lease-close evidence as soon as a standby is appointed. */
export async function enableStandby(
  tx: StoreTransaction,
  local: Successor,
  target: Successor,
  now = Date.now(),
) {
  await requireFullStore(tx);
  const s = await storedRole(tx);
  if (s?.role !== "coordinator" || s.lifecycle) throw new Error("not_coordinator");
  const bound = s.identity ?? s.authority;
  if (
    bound.coordinator !== local.node ||
    !local.key ||
    bound.key !== local.key ||
    local.key === target.key
  )
    throw new Error("invalid standby binding");
  const held = await tx.get("authority", "standby");
  if (held) {
    if (!isDeepStrictEqual(JSON.parse(held), target)) throw new Error("standby already appointed");
    return;
  }
  await checkNamespace(tx, s.authority.epoch + 1, target);
  await transitionSchema(tx);
  await captureAcceptedPushes(tx, now);
  await tx.put("authority", "standby", JSON.stringify(target));
}
