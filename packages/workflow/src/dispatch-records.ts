/**
 * What the coordinator keeps of each lease it granted, durably, so a restart neither loses nor
 * repeats anything (ADR-0014, ADR-0018 "Leases and their access"):
 *
 * - the access record: the request it built, the ids (never the secrets) of the git session,
 *   model token and data-plane grant, the hard cap, and the frozen snapshot of the session's
 *   push records once taken (it survives the session's close);
 * - an index by fence, by the worker's claim id, and by attempt (every lease granted for it);
 * - the open leases, whose access the sweep revokes once they are no longer live, and the closed
 *   ones with a grant whose revocation isn't confirmed (it failed, or this process has no adapter
 *   for it yet), which the sweep retries until each is revoked or has lapsed, with tokens no
 *   upstream can revoke, kept until they lapse, or with a live lease's head still to take
 *   (`closing`), which the sweep resumes;
 * - whether the worker took its assignment up (`renewed`, written with the renewal), and a
 *   replayed claim's hand-back in progress (`handingBack`), each in one transaction with what it
 *   checks (P2-20 blocker 1);
 * - the path reservation it holds (P2-40b), so the node that closes the lease releases it, and
 *   the deadline it was last confirmed for, which bounds every renewal of the lease (P2-F77) as
 *   the limit core's own lease row keeps (P2-F81);
 * - an upload receipt per blob a lease uploaded (`UploadReceipt` in `@agentrail/sync`);
 * - the run's accepted head per push ref, with its provenance; a live lease's close writes it in
 *   the transaction that checks the lease is still live (R1a-H7), for a hand-back the log took
 *   only: its committed `lease.released`, not just the release's receipt (R3f M1, R3h M1).
 *
 * They are local to the coordinator's store, in its `lease` bucket beside core's lease rows (whose
 * keys are run streams, `run:<id>`; none of these keys starts so). A replica never needs them: it
 * checks no reports.
 */
import type { NodeId, Sha256, StageInstance } from "@agentrail/contracts";
import { type Fence, journalAcceptedPush, orderedCommits } from "@agentrail/core";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { AcceptedHead, AgentStageRequest, GitPushRecord, LeaseId } from "./contract.ts";
import type { HeldReservation } from "./reservations.ts";

/** The grants a lease can hold, each revoked on its own. */
export type GrantKind = "git" | "model" | "dataPlane" | "broker";

export type AccessRecord = {
  leaseId: LeaseId;
  fence: Fence;
  worker: NodeId;
  claimId: string;
  /**
   * What the claim asked for (P2-R3a M2): one run's attempts (`claimRun`, its run id), or any
   * run's (`null`). A claim id answers one scope, so a retry after a restart that asks for
   * another is refused before anything is handed back. Absent on records from before Wave 3b:
   * only the awarded run (`runId`) is known.
   */
  claimTarget?: string | null;
  runId: string;
  stage: StageInstance;
  pool: string;
  /** The request it was granted with: what a report is checked against. */
  request: AgentStageRequest;
  grantedAt: number;
  /** The latest any grant of this lease may reach (ADR-0018's hard cap). */
  cap: number;
  /** The worker shares the coordinator's blob store (the one-process path): no upload receipts. */
  trusted: boolean;
  /**
   * The worker renewed it (or reported under it), so it had its assignment. Written in the
   * transaction that renews core's lease (P2-20 blocker 1), so a replayed claim's cleanup, which
   * checks it in its own transaction, never hands back a lease a heartbeat has taken up.
   */
  renewed: boolean;
  /**
   * A replayed claim found the assignment unclaimed (never renewed) and is handing the lease back:
   * from this transaction on, no renewal or report takes it up (P2-20 blocker 1). If the log then
   * refuses the release, the lease runs out and the sweep closes it.
   */
  handingBack?: { at: number };
  /**
   * A live lease's close that still owes its head (P2-20 blocker 3): the session is to be frozen
   * and snapshotted and its last accepted push accepted, under the live fence, then core's lease
   * released (`release`), and only then the session revoked. Written with `closed`, so a restart
   * or a stalled freeze leaves it to the next sweep, which resumes it while the fence is live and
   * drops it once the lease has ended (a push under an ended lease never becomes a head).
   */
  closing?: {
    release: boolean;
    /**
     * When its head was taken, or found to be none (P2-F38, H5): written in the transaction that
     * accepts the head under the live fence, so a close resumed after it never takes it again.
     */
    headAt?: number;
  };
  /**
   * The path reservation the lease took before it was recorded (P2-40b): a partitioned fanout
   * branch's partition's paths. Renewed with the lease and released where the lease's record is
   * closed, after a restart too; one nothing released lapses on its own.
   */
  reservation?: HeldReservation;
  /**
   * The deadline the context domain last confirmed for `reservation`, in ms (P2-F77, M2): when it
   * was taken, when its assignment was handed out, and at each renewal whose heartbeat answered.
   * A renewal gives the lease no time past it, so a lease never outlives the paths it was granted
   * with. Written in the transaction that renews or confirms core's lease, which names it to core
   * as the lease's limit (P2-F81): core's own row keeps it, and its expiry never passes it. It
   * moves later only. Absent on a record from before it was kept: the lease's own expiry stands
   * for it, so only a heartbeat that answers moves such a lease.
   */
  reservationUntil?: number;
  git?: { sessionId: string; frozen: boolean };
  model?: { id: string };
  dataPlane?: { grantId: string };
  /**
   * The broker was configured when the lease was granted, so it may hold the lease's deadline and
   * tokens (P2-07): their revocation is owed even by a process started without the broker.
   * Absent on older records: owed when this process has a broker.
   */
  broker?: boolean;
  /**
   * The session's push records, taken before a report was checked or the lease closed, with what
   * they prove (P2-F38, H5): the session they were read from (`sessionId`), whether it was frozen
   * before they were read (`frozen`: no push landed after them), and whether every record is
   * there (`complete`: false past `PUSH_RECORDS`). A frozen snapshot of the lease's own session
   * is the close's evidence after a restart, even once factory-net has lost the session. Older
   * records have none of the three, and prove nothing on their own.
   */
  snapshot?: {
    pushes: GitPushRecord[];
    at: number;
    sessionId?: string;
    frozen?: boolean;
    complete?: boolean;
  };
  /**
   * Its access was revoked: why, and when. It leaves the open index once every grant's
   * revocation succeeded; until then `unrevoked` names those still to retry.
   */
  closed?: { at: number; why: "reported" | "released" | "expired" | "canceled" | "failed" };
  /**
   * Grants whose revocation isn't confirmed: it failed (an unreachable data plane, a broker that
   * counted failed upstream revocations), or this process has no adapter for the grant (a restart
   * without it). The sweep retries each until its own adapter confirms it, or it has lapsed.
   */
  unrevoked?: GrantKind[];
  /**
   * When a pending grant lapses on its own, where that is later than the hard cap and one TTL
   * (the broker's upstream tokens: its `pendingUntil`), in ms. A pending broker revocation lapses
   * only so: without a `pendingUntil` it is owed until the broker confirms it (R1a-H7, R1c-H3).
   */
  lapses?: Partial<Record<GrantKind, number>>;
  /**
   * Grants revoked as far as they can be, whose remaining tokens no upstream can revoke and lapse
   * on their own at the time given (the broker's `failed: 0, pending: n` with a future
   * `pendingUntil`), in ms: kept, and never asked again, until then (R1e).
   */
  lapsing?: Partial<Record<GrantKind, number>>;
};

/**
 * Whether a record still owes something: a revocation to retry, tokens yet to lapse, or a live
 * lease's head still to take.
 */
export const owes = (r: AccessRecord) =>
  (r.unrevoked?.length ?? 0) > 0 ||
  Object.keys(r.lapsing ?? {}).length > 0 ||
  r.closing !== undefined;

/** Whether two fences name the same lease, holder included. */
export const sameFence = (a: Fence, b: Fence) =>
  a.stream === b.stream &&
  a.holder === b.holder &&
  a.epoch === b.epoch &&
  a.generation === b.generation;

/** The coordinator's record of one lease upload (`UploadReceipt` in `@agentrail/sync`). */
export type LeaseUpload = {
  leaseId: LeaseId;
  fence: Fence;
  hash: Sha256;
  sizeBytes: number;
  mediaType: string;
  existing: boolean;
  at: number;
};

/** A run's accepted head for one ref, and the head a report in progress would make it. */
type HeadRecord = {
  current?: AcceptedHead;
  pending?: AcceptedHead;
  adopted?: {
    runId: string;
    ref: string;
    sha: string;
    artifact: string;
    leaseId?: string;
    sessionId?: never;
    push?: never;
  };
};

const fenceKey = (f: Fence) => `fence:${JSON.stringify([f.stream, f.generation, f.epoch])}`;
const claimKey = (worker: string, claimId: string) => `claim:${JSON.stringify([worker, claimId])}`;
/** One key per attempt; a fanout branch's names its branch too (P2-37). */
const attemptKey = (runId: string, stage: StageInstance) =>
  `attempt:${JSON.stringify(
    stage.branch === undefined
      ? [runId, stage.id, stage.attempt]
      : [runId, stage.id, stage.attempt, stage.branch],
  )}`;
const uploadKey = (leaseId: string, hash: string) => `upload:${JSON.stringify([leaseId, hash])}`;
const headKey = (runId: string, ref: string) => `head:${JSON.stringify([runId, ref])}`;
const accessKey = (leaseId: string) => `access:${leaseId}`;
const OPEN = "open-leases";

async function read<T>(tx: StoreTransaction, key: string): Promise<T | undefined> {
  const raw = await tx.get("lease", key);
  return raw === undefined ? undefined : (JSON.parse(raw) as T);
}
const write = (tx: StoreTransaction, key: string, value: unknown) =>
  tx.put("lease", key, JSON.stringify(value));

/**
 * Whether `fence` is the stream's current lease at `now`, without renewing it: core's lease row,
 * read as core's `permits` reads it (`packages/core/src/leases.ts`), inside the caller's
 * transaction.
 */
export async function leaseState(
  tx: StoreTransaction,
  fence: Fence,
  now: number,
): Promise<{ live: boolean; expires: number }> {
  const raw = await tx.get("lease", fence.stream);
  if (raw === undefined) return { live: false, expires: 0 };
  const lease = JSON.parse(raw) as Fence & {
    expires: number;
    grantedAt?: number;
    until?: number;
    limit?: number;
  };
  const generation = Number((await tx.get("clock", "generation")) ?? 1);
  // Core keeps `expires` within the row's deadline and its limit (the hard cap, and the deadline
  // the lease's paths are confirmed for, P2-F81); both are read here as core's own check reads
  // them.
  const held =
    lease.holder === fence.holder &&
    lease.epoch === fence.epoch &&
    lease.generation === fence.generation &&
    lease.generation === generation &&
    lease.expires > now &&
    (lease.until === undefined || now < lease.until) &&
    (lease.limit === undefined || now < lease.limit) &&
    (lease.grantedAt === undefined || now >= lease.grantedAt);
  return { live: held, expires: held ? lease.expires : 0 };
}

/** A lease's access record, read inside the caller's transaction. */
export const accessIn = (tx: StoreTransaction, leaseId: string) =>
  read<AccessRecord>(tx, accessKey(leaseId));

/**
 * Whether the log decided the lease's release (`lease_released`, keyed `release:<leaseId>`): core's
 * receipt for it, read inside the caller's transaction. A release the log refused (its clock
 * ahead, say) has none, and the lease still stands (R1f-M2, P2-20 blocker 8). A receipt alone
 * isn't a hand-back: one decided after the attempt ended (a cancel) commits nothing
 * (`handedBackIn`).
 */
export async function releasedIn(tx: StoreTransaction, leaseId: string): Promise<boolean> {
  return (await tx.get("receipt", `release:${leaseId}`)) !== undefined;
}

/**
 * Whether the log took the lease's hand-back (R3h M1): its release's receipt (`releasedIn`) names
 * a `lease.released` of this lease that the same commit appended, read inside the caller's
 * transaction. A release decided once the attempt had ended (a cancel released the lease first)
 * has a receipt with no events: the attempt isn't offered again, so the lease hands nothing back.
 */
export async function handedBackIn(tx: StoreTransaction, leaseId: string): Promise<boolean> {
  const raw = await tx.get("receipt", `release:${leaseId}`);
  if (raw === undefined) return false;
  const { events } = JSON.parse(raw) as { events?: readonly string[] };
  for (const id of events ?? []) {
    const event = await tx.event(id);
    if (
      event?.type === "lease.released" &&
      (event.payload as { leaseId?: unknown }).leaseId === leaseId
    )
      return true;
  }
  return false;
}

/**
 * A run's accepted head for its ref, written inside the caller's transaction: the one that checks
 * the live fence of the lease whose close it comes from (R1a-H7), that the log took its hand-back
 * (`handedBackIn`, R3f M1, R3h M1), and marks that close's head taken (P2-F38, H5).
 */
export async function acceptHeadIn(tx: StoreTransaction, head: AcceptedHead) {
  await journalAcceptedPush(tx, head, head.push.at);
  await write(tx, headKey(head.runId, head.ref), { current: head } satisfies HeadRecord);
}

/**
 * Records a grant inside the caller's transaction (one under writer authority and the fence that
 * also bounds core's lease by the record's hard cap, P2-F38): the access record and its indexes,
 * and the lease among the open ones.
 */
export async function grantedIn(t: StoreTransaction, record: AccessRecord) {
  await write(t, accessKey(record.leaseId), record);
  await write(t, fenceKey(record.fence), record.leaseId);
  await write(t, claimKey(record.worker, record.claimId), record.leaseId);
  const attempt = (await read<string[]>(t, attemptKey(record.runId, record.stage))) ?? [];
  if (!attempt.includes(record.leaseId))
    await write(t, attemptKey(record.runId, record.stage), [...attempt, record.leaseId]);
  const open = (await read<string[]>(t, OPEN)) ?? [];
  if (!open.includes(record.leaseId)) await write(t, OPEN, [...open, record.leaseId]);
}

/**
 * Changes a lease's access record inside the caller's transaction (one under writer authority,
 * say: `leases.under` in `@agentrail/core`). Returns the record as written; undefined: none.
 */
export async function updateIn(
  t: StoreTransaction,
  leaseId: string,
  change: (r: AccessRecord) => AccessRecord,
): Promise<AccessRecord | undefined> {
  const r = await read<AccessRecord>(t, accessKey(leaseId));
  if (!r) return undefined;
  const next = change(structuredClone(r));
  await write(t, accessKey(leaseId), next);
  // A closed lease stays in the open index while it owes something (a revocation to retry,
  // tokens yet to lapse), and is back in it when a grant that arrived late is owed (R1e).
  if (next.closed) {
    const open = (await read<string[]>(t, OPEN)) ?? [];
    if (!owes(next) && open.includes(leaseId))
      await write(
        t,
        OPEN,
        open.filter((id) => id !== leaseId),
      );
    else if (owes(next) && !open.includes(leaseId)) await write(t, OPEN, [...open, leaseId]);
  }
  return next;
}

export function leaseRecords(store: EventStore) {
  const tx = <T>(work: (tx: StoreTransaction) => Promise<T>) => store.transaction(work);
  return {
    /** Records a grant: the access record and its indexes, and the lease among the open ones. */
    granted(record: AccessRecord) {
      return tx((t) => grantedIn(t, record));
    },
    get: (leaseId: string) => tx((t) => read<AccessRecord>(t, accessKey(leaseId))),
    /**
     * The lease `fence` names, only when every field of it matches the one granted: the index
     * leaves out the holder, so another worker's fence with the same epoch finds nothing.
     */
    byFence: (fence: Fence) =>
      tx(async (t) => {
        const leaseId = await read<string>(t, fenceKey(fence));
        const r =
          leaseId === undefined ? undefined : await read<AccessRecord>(t, accessKey(leaseId));
        return r && sameFence(r.fence, fence) ? r : undefined;
      }),
    byClaim: (worker: string, claimId: string) =>
      tx(async (t) => {
        const leaseId = await read<string>(t, claimKey(worker, claimId));
        return leaseId === undefined ? undefined : read<AccessRecord>(t, accessKey(leaseId));
      }),
    /** Every lease granted for an attempt, oldest first. */
    attempt: (runId: string, stage: StageInstance) =>
      tx(async (t) => (await read<string[]>(t, attemptKey(runId, stage))) ?? []),
    /** Changes a record in one transaction. Returns the record as written. */
    update(leaseId: string, change: (r: AccessRecord) => AccessRecord) {
      return tx((t) => updateIn(t, leaseId, change));
    },
    /** The leases whose access hasn't been revoked yet, with their records. */
    open: () =>
      tx(async (t) => {
        const ids = (await read<string[]>(t, OPEN)) ?? [];
        const out: AccessRecord[] = [];
        for (const id of ids) {
          const r = await read<AccessRecord>(t, accessKey(id));
          if (r && !r.closed) out.push(r);
        }
        return out;
      }),
    /** Closed leases that still owe something: a revocation to retry, or tokens yet to lapse. */
    unrevoked: () =>
      tx(async (t) => {
        const ids = (await read<string[]>(t, OPEN)) ?? [];
        const out: AccessRecord[] = [];
        for (const id of ids) {
          const r = await read<AccessRecord>(t, accessKey(id));
          if (r?.closed && owes(r)) out.push(r);
        }
        return out;
      }),
    upload(receipt: LeaseUpload) {
      return tx((t) => write(t, uploadKey(receipt.leaseId, receipt.hash), receipt));
    },
    uploaded: (leaseId: string, hash: string) =>
      tx((t) => read<LeaseUpload>(t, uploadKey(leaseId, hash))),
    /**
     * The run's accepted head for `ref`: a pending one counts once its lease's outcome is
     * recorded (`recorded(leaseId)`), so a crash between the two can't lose it.
     */
    async head(runId: string, ref: string, recorded: (leaseId: string) => Promise<boolean>) {
      const h = await tx((t) => read<HeadRecord>(t, headKey(runId, ref)));
      if (h?.pending && (await recorded(h.pending.leaseId))) return h.pending;
      return h?.current ?? h?.adopted;
    },
    /** Notes the head a report will make the run's, before the report is recorded. */
    pendingHead(head: AcceptedHead) {
      return tx(async (t) => {
        const h = (await read<HeadRecord>(t, headKey(head.runId, head.ref))) ?? {};
        await write(t, headKey(head.runId, head.ref), { ...h, pending: head });
      });
    },
    /** Settles the pending head: accepted (`true`) or dropped. */
    settleHead(runId: string, ref: string, leaseId: string, accepted: boolean) {
      return tx(async (t) => {
        const h = await read<HeadRecord>(t, headKey(runId, ref));
        if (!h?.pending || h.pending.leaseId !== leaseId) return;
        if (accepted) await journalAcceptedPush(t, h.pending, h.pending.push.at);
        const next: HeadRecord = accepted
          ? { current: h.pending }
          : h.current
            ? { current: h.current }
            : h.adopted
              ? { adopted: h.adopted }
              : {};
        await write(t, headKey(runId, ref), next);
      });
    },
  };
}

export type LeaseRecords = ReturnType<typeof leaseRecords>;

/** Restore report evidence from accepted git artifacts without inventing a push/session record. */
export async function rebuildAcceptedHeads(tx: StoreTransaction) {
  const receipts = await tx.entries?.("receipt");
  if (!receipts) throw new Error("receipt enumeration required");
  const outcomes = new Map<string, string>();
  for (const { key, value } of receipts) {
    if (!key.startsWith("outcome:")) continue;
    for (const id of (JSON.parse(value) as { events: string[] }).events)
      outcomes.set(id, key.slice(8));
  }
  for await (const commit of orderedCommits(tx)) {
    if (commit.acceptedHead) {
      const h = commit.acceptedHead;
      await write(tx, headKey(h.runId, h.ref), { current: h });
    }
    for (const event of commit.events) {
      if (event.type !== "artifact.recorded") continue;
      const { manifest } = event.payload as import("@agentrail/contracts").ArtifactRecordedPayload;
      const git = manifest.git;
      if (
        manifest.type !== "git/change" ||
        !git?.branch ||
        !git.commit ||
        !event.stream.startsWith("run:")
      )
        continue;
      const runId = manifest.producedBy.runId;
      if (event.stream !== "run:" + runId) continue;
      const ref = "refs/heads/" + git.branch;
      const leaseId = outcomes.get(event.id);
      const adopted = {
        runId,
        ref,
        sha: git.commit,
        artifact: event.id,
        ...(leaseId ? { leaseId } : {}),
      };
      await write(tx, headKey(runId, ref), { adopted });
    }
  }
}
