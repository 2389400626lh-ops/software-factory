/**
 * What the coordinator keeps of each lease it granted, durably, so a restart neither loses nor
 * repeats anything (ADR-0014, ADR-0018 "Leases and their access"):
 *
 * - the access record: the request it built, the ids (never the secrets) of the git session,
 *   model token and data-plane grant, the hard cap, and the frozen snapshot of the session's
 *   push records once taken (it survives the session's close);
 * - an index by fence, by the worker's claim id, and by attempt (every lease granted for it);
 * - the open leases, whose access the sweep revokes once they are no longer live, and the closed
 *   ones whose revocation failed, which the sweep retries until every grant is gone;
 * - an upload receipt per blob a lease uploaded (`UploadReceipt` in `@agentrail/sync`);
 * - the run's accepted head per push ref, with its provenance.
 *
 * They are local to the coordinator's store, in its `lease` bucket beside core's lease rows (whose
 * keys are run streams, `run:<id>`; none of these keys starts so). A replica never needs them: it
 * checks no reports.
 */
import type { NodeId, Sha256, StageInstance } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { AcceptedHead, AgentStageRequest, GitPushRecord, LeaseId } from "./contract.ts";

/** The grants a lease can hold, each revoked on its own. */
export type GrantKind = "git" | "model" | "dataPlane" | "broker";

export type AccessRecord = {
  leaseId: LeaseId;
  fence: Fence;
  worker: NodeId;
  claimId: string;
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
  /** The worker renewed it, so it had its assignment. */
  renewed: boolean;
  git?: { sessionId: string; frozen: boolean };
  model?: { id: string };
  dataPlane?: { grantId: string };
  /** The frozen session's push records, taken before a report was checked or the lease closed. */
  snapshot?: { pushes: GitPushRecord[]; at: number };
  /**
   * Its access was revoked: why, and when. It leaves the open index once every grant's
   * revocation succeeded; until then `unrevoked` names those still to retry.
   */
  closed?: { at: number; why: "reported" | "released" | "expired" | "canceled" | "failed" };
  /** Grants whose revocation failed (an unreachable data plane): the sweep retries them. */
  unrevoked?: GrantKind[];
};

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
type HeadRecord = { current?: AcceptedHead; pending?: AcceptedHead };

const fenceKey = (f: Fence) => `fence:${JSON.stringify([f.stream, f.generation, f.epoch])}`;
const claimKey = (worker: string, claimId: string) => `claim:${JSON.stringify([worker, claimId])}`;
const attemptKey = (runId: string, stage: StageInstance) =>
  `attempt:${JSON.stringify([runId, stage.id, stage.attempt])}`;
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

export function leaseRecords(store: EventStore) {
  const tx = <T>(work: (tx: StoreTransaction) => Promise<T>) => store.transaction(work);
  return {
    /** Records a grant: the access record and its indexes, and the lease among the open ones. */
    granted(record: AccessRecord) {
      return tx(async (t) => {
        await write(t, accessKey(record.leaseId), record);
        await write(t, fenceKey(record.fence), record.leaseId);
        await write(t, claimKey(record.worker, record.claimId), record.leaseId);
        const attempt = (await read<string[]>(t, attemptKey(record.runId, record.stage))) ?? [];
        if (!attempt.includes(record.leaseId))
          await write(t, attemptKey(record.runId, record.stage), [...attempt, record.leaseId]);
        const open = (await read<string[]>(t, OPEN)) ?? [];
        if (!open.includes(record.leaseId)) await write(t, OPEN, [...open, record.leaseId]);
      });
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
      return tx(async (t) => {
        const r = await read<AccessRecord>(t, accessKey(leaseId));
        if (!r) return undefined;
        const next = change(structuredClone(r));
        await write(t, accessKey(leaseId), next);
        // A closed lease stays in the open index while a revocation is still to retry.
        if (next.closed && !next.unrevoked?.length) {
          const open = (await read<string[]>(t, OPEN)) ?? [];
          if (open.includes(leaseId))
            await write(
              t,
              OPEN,
              open.filter((id) => id !== leaseId),
            );
        }
        return next;
      });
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
    /** Closed leases with a grant whose revocation failed, to retry. */
    unrevoked: () =>
      tx(async (t) => {
        const ids = (await read<string[]>(t, OPEN)) ?? [];
        const out: AccessRecord[] = [];
        for (const id of ids) {
          const r = await read<AccessRecord>(t, accessKey(id));
          if (r?.closed && r.unrevoked?.length) out.push(r);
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
      return h?.current;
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
        const next: HeadRecord = accepted
          ? { current: h.pending }
          : h.current
            ? { current: h.current }
            : {};
        await write(t, headKey(runId, ref), next);
      });
    },
    /** A live lease's close: its frozen snapshot's last accepted push is the run's head now. */
    acceptHead(head: AcceptedHead) {
      return tx((t) => write(t, headKey(head.runId, head.ref), { current: head }));
    },
  };
}

export type LeaseRecords = ReturnType<typeof leaseRecords>;
