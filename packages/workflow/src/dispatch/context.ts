import type { NodeId } from "@agentrail/contracts";
import type { AttemptAssignment, Result, WorkerHello, WorkerRefusal } from "../contract.ts";
import { leaseRecords } from "../dispatch-records.ts";
import {
  type Confirmed,
  type DispatcherOptions,
  type GrantCheck,
  PREVIEW_PORTS,
  portRange,
  REAL_TIMERS,
  type WorkerGrant,
} from "./options.ts";
import type { Refused } from "./refusals.ts";

export function createDispatchContext(options: DispatcherOptions) {
  const { engine } = options;
  const core = engine.core;
  const store = engine.options.store;
  const records = leaseRecords(store);
  const clock = engine.clock;
  const ttl = options.leaseTtlMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.floor(ttl / 3));
  const access = options.access ?? {};
  const timers = options.timers ?? REAL_TIMERS;
  const mono = options.monotonic ?? (() => performance.now());
  const requestPrepareMs = options.requestPrepareMs ?? 120_000;
  /** The time from prepared request to completed handover (R1e). */
  const handoverMs = Math.max(1, Math.min(Math.floor(ttl / 2), HANDOVER_CAP_MS));
  const onError = (e: unknown) => options.onError?.(e);
  /** The path reservations attempts take (`DispatcherOptions.reservations`, `reserveThrough`). */
  const reservations = options.reservations;
  /** The ports a preview's URL may name (`DispatcherOptions.previewPorts`). */
  const previewPorts = portRange(options.previewPorts) ?? PREVIEW_PORTS;
  /** Each worker's grant as its latest call proved it, and how to ask for it again. */
  const grants = new Map<NodeId, { grant: WorkerGrant; check?: GrantCheck }>();
  const welcomed = new Map<NodeId, { hello: WorkerHello; pools: readonly string[] }>();
  /**
   * Assignments answered, by worker and claim id, until the lease's first renewal, with the run
   * the claim was cut to (`claimRun`; undefined: any run): a retry is answered only for that.
   */
  const replies = new Map<
    string,
    {
      answer: Promise<Result<AttemptAssignment | null, WorkerRefusal>>;
      target: string | undefined;
    }
  >();
  /** Confirmed grants for claim replay and note redaction. Keep until close, including after
   * the first heartbeat drops the assignment reply. No raw capability goes to durable storage. */
  const handedOut = new Map<string, Confirmed>();
  /**
   * Runs with a grant in progress, so two claims never grant one attempt: each a pool's slot
   * reserved, released by the reservation that holds it only (principle 3: before a handover
   * that hands nothing out waits on any adapter).
   */
  const granting = new Map<string, { pool: string }>();
  /**
   * Revocations in flight in this process, by lease and grant: the sweep doesn't ask an adapter
   * again while one is still answering (P2-F27), and retries what it leaves owed once it has.
   */
  const revoking = new Map<string, number>();
  /** Reports in progress, by lease id: one at a time per lease. */
  const reporting = new Map<string, Promise<unknown>>();
  /** A live lease's close finishing in this process (its head, then core's lease, then git). */
  const finishing = new Map<string, Promise<"closed" | "not-authority">>();
  const waiters = new Set<() => void>();
  /**
   * Admission, one at a time: the pool's count is read and its slot reserved (`granting`) with no
   * other admission between the two (H5), so two claims never both take a pool's last slot. The
   * slot stays reserved until the grant's record counts it, and is released if the grant fails.
   */
  const admitting: Promise<unknown> = Promise.resolve();
  const yielded = new WeakSet<Refused>();
  return {
    options,
    engine,
    core,
    store,
    records,
    clock,
    ttl,
    heartbeatMs,
    access,
    timers,
    mono,
    requestPrepareMs,
    handoverMs,
    onError,
    reservations,
    previewPorts,
    grants,
    welcomed,
    replies,
    handedOut,
    granting,
    revoking,
    reporting,
    finishing,
    waiters,
    admitting,
    yielded,
  };
}

export type DispatchContext = ReturnType<typeof createDispatchContext>;

/** The longest a claim's handover may take, whatever the lease's TTL (R1e). */
const HANDOVER_CAP_MS = 10_000;

export function kick(context: DispatchContext) {
  const { waiters } = context;
  for (const wake of [...waiters]) wake();
}

/**
 * Waits for adapter work at most one heartbeat (principle 3): a worker's answer and the sweep
 * never wait longer on a stalled adapter. `until`: the monotonic deadline the wait ends at, one
 * heartbeat from now by default; the sweep passes the one it took when it began, so all of its
 * closes and retries share one heartbeat (P2-F38, M1). What is still in flight then settles its
 * own debt when it answers, and the sweep retries what it leaves owed.
 */
export function awhile(
  context: DispatchContext,
  work: Promise<unknown>,
  until?: number,
): Promise<void> {
  const { timers, mono, onError } = context;
  const deadline = until === undefined ? mono() + context.heartbeatMs : until;
  const left = Math.ceil(deadline - mono());
  if (left <= 0) {
    void work.catch(onError);
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = timers.set(resolve, left);
    void work.catch(onError).finally(() => {
      timers.clear(timer);
      resolve();
    });
  });
}
