/**
 * The coordinator's side of the worker protocol (ADR-0014, ADR-0018): `WorkerService`, for
 * workers in this process and in others. Only the coordinator writes the log: a worker claims an
 * attempt, renews its lease, reads its own push records and reports, and the dispatcher records
 * what it reported after checking it against the request it kept and the git proxy's push
 * records.
 *
 * - **Every call names a lease the caller holds** (H1): the fence's holder is the worker the
 *   transport proved, and the lease's record matches every field of the fence. Another worker's
 *   lease is never renewed, reported, released or closed on its behalf.
 * - **Claims** match a ready agent attempt to the worker's welcomed pools intersected with the
 *   grant proved for this very call (H8), its tags, its sandbox providers and harnesses, and the
 *   pool's cap. Admission reads a pool's count and reserves its slot with no other admission
 *   between the two (H5). The grant claims core's lease (holder = the worker), records
 *   `lease.granted` with a lease id naming the full fence, builds the request as the one-process
 *   scheduler did, and opens the lease's access: a git session, a model token, and for a worker
 *   behind the relay a data-plane grant, each lapsing at the lease's expiry (the session one TTL
 *   later) and never past the hard cap. A grant that fails after the claim revokes what it opened
 *   (the data-plane grant too when its install answered as failed) and releases the lease
 *   (`unavailable`).
 * - **Retried claims** (problem 6) are answered from memory, by authenticated worker and claim id,
 *   until the lease's first renewal: only while the lease is live and held by that worker, with
 *   the time left (`remainingMs`). The answer is installed before anything is awaited, so a retry
 *   racing its original gets the same assignment (H5). After a restart the reply is gone; a
 *   retried claim whose lease was never renewed revokes its access and releases it
 *   (`stale_fence`, `released`).
 * - **Renewals** move the access with the lease, later only and within the cap. A renewal of an
 *   attempt that is no longer the run's (a cancel) closes the lease (`stale_fence`, `canceled`).
 * - **Reports** (problem 7) are answered from their receipt first: the same bytes get the first
 *   answer (`duplicate`) even after the lease ended, other bytes are `invalid_report`. A new
 *   report needs a live fence. The dispatcher freezes the lease's git session, snapshots its push
 *   records, checks every named blob's upload receipt (a remote worker's), rebuilds a `git/change`
 *   from the request and the snapshot (or the run's accepted head when this session accepted no
 *   push), and records `agent_outcome` with the digest of `{ worker, fence, report }`. A head is
 *   taken only from evidence the coordinator holds, frozen and complete (H6): a remote worker
 *   with no coordinator session, a proxy that can't freeze, or records cut short (`record_limit`)
 *   make a `git/change` `invalid_report`. A report under a lease that ended while another was
 *   granted for the attempt records `lease.conflict_detected`, once.
 * - **The sweep** (every scheduler round, and at startup before the data plane opens) reclaims
 *   attempts whose lease ran out (`lease.expired`: the run is `stalled`), revokes the access of
 *   every lease that is no longer live or whose attempt is no longer the run's (a cancel whose
 *   worker stopped renewing), and retries every revocation that failed (H7): a failed one stays in
 *   the lease's record until it succeeds or the hard cap has passed.
 */
import type { NodeId, Sha256, StageInstance } from "@agentrail/contracts";
import { type Fence, type Json, requestDigest } from "@agentrail/core";
import { canonical, gitChangeHash, hashBytes } from "./canonical.ts";
import type {
  AgentStageOutcome,
  AgentStageRequest,
  AttemptAccess,
  AttemptAssignment,
  AttemptReport,
  GitChange,
  GitProxy,
  GitPushRecord,
  GitSession,
  LeaseGrant,
  LeaseId,
  LeaseRenewal,
  ProducedArtifact,
  PushEvidence,
  ReleaseAccepted,
  ReportAccepted,
  Result,
  WorkClaim,
  WorkerHello,
  WorkerRefusal,
  WorkerService,
  WorkerWelcome,
} from "./contract.ts";
import {
  type AccessRecord,
  type GrantKind,
  type LeaseUpload,
  leaseRecords,
  sameFence,
} from "./dispatch-records.ts";
import {
  type AgentCurrent,
  AgentIOTimeout,
  agentIO,
  agentPool,
  buildRequest,
  errorText,
  outcomeBlobs,
  type RepoInfo,
  requestBlobs,
  toBody,
} from "./dispatch-request.ts";
import { SYSTEM } from "./domain.ts";
import { runStream, type WorkflowEngine } from "./engine.ts";
import { type RunView, TERMINAL } from "./state.ts";

/**
 * What the transport proved about a worker (`PeerIdentity` in `@agentrail/sync`, cut down). The
 * routes admit it before every call; the one-process path admits its own worker.
 */
export type WorkerGrant = {
  /** The stable key the transport proved (the tailnet's stable node id, `unix:<uid>`, `local`). */
  key: string;
  /** The pools its grant allows. `*`: every pool (the one-process worker). */
  pools: readonly string[] | "*";
  /** The tags pools' `worker_tags` match against, from the grant. `*`: any. */
  tags: readonly string[] | "*";
  /** Its sandboxes reach the coordinator through the relay, so a lease needs a data-plane grant. */
  relay: boolean;
  /** It writes the coordinator's own blob store (the one-process path): no upload receipts. */
  trusted: boolean;
  /**
   * A person's own machine (its identity has an owner), not a tagged node. It may offer only
   * sandbox providers that enforce default-deny egress (ADR-0014 "Joining", rule 5).
   */
  person?: boolean;
};

/** The providers whose sandboxes can reach only the relay (Docker's egress gateway; SSH, ADR-0012). */
const DEFAULT_DENY = new Set(["docker", "ssh"]);

/** The worker of the one-process path: every pool, every tag, the coordinator's own store. */
export const LOCAL_GRANT: WorkerGrant = {
  key: "local",
  pools: "*",
  tags: "*",
  relay: false,
  trusted: true,
};

/**
 * What a lease gets, each lapsing on the clock of the process that enforces it (ADR-0018). All
 * optional: without `git` the executor opens its own session, as in Phase 1, and no push evidence
 * is checked.
 */
export type LeaseAccess = {
  git?: {
    proxy: GitProxy;
    /** The upstream credential the proxy fetches when it needs one. Never sent to a worker. */
    credential(
      repo: string,
      signal: AbortSignal,
    ): Promise<Result<{ token: string; expiresAt: number }>>;
    /** Where the attempt's sandbox connects from. */
    reach(request: AgentStageRequest, worker: WorkerGrant): "loopback" | "docker";
  };
  /** Model-proxy tokens per lease (P2-20). */
  model?: {
    mint(lease: {
      runId: string;
      leaseId: LeaseId;
      stage: StageInstance;
      expiresAt: number;
      cap: number;
    }): Promise<Result<{ id: string; token: string; expiresAt: number }>>;
    renew?(id: string, expiresAt: number): Promise<Result<void>>;
    revoke(id: string): Promise<void>;
  };
  /** factory-net's data plane (P2-06): a remote worker's relay traffic, per lease. */
  dataPlane?: {
    installGrant(grant: {
      id: string;
      peerId: string;
      expiresAt: number;
      /** The latest a renewal may move it to, fixed at install: the lease's hard cap. */
      maxExpiresAt?: number;
      gitSessionId?: string;
      modelToken?: string;
    }): Promise<Result<void>>;
    renewGrant(id: string, expiresAt: number): Promise<Result<void>>;
    revokeGrant(id: string): Promise<Result<void>>;
  };
  /** The broker's lease deadline per run token (P2-07), in epoch seconds. */
  broker?: {
    renewLease(runId: string, leaseId: string, expiresAt: number): boolean | Promise<boolean>;
    revokeLease(runId: string, leaseId: string): Promise<unknown>;
  };
};

export type DispatcherOptions = {
  engine: WorkflowEngine;
  resolveRepo(slug: string, signal: AbortSignal): Promise<Result<RepoInfo>>;
  /** This coordinator's node id, for the welcome. Default: the engine's. */
  node?: NodeId;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  access?: LeaseAccess;
  /** How often a long-polled claim looks again when nothing wakes it. Default 250 ms. */
  pollMs?: number;
  /**
   * Told when a claim was granted a lease and starts preparing its request (the repository's
   * base, the inputs), which may take a while: the scheduler stops waiting for its own worker's
   * claim then (M7).
   */
  onPreparing?(worker: NodeId): void;
  onError?(error: unknown): void;
};

/** The longest a claim is held (`SYNC_LIMITS.waitMs`). */
const MAX_WAIT_MS = 30_000;
/** The largest report (`SYNC_LIMITS.requestBytes`). */
const REPORT_BYTES = 4 * 1024 * 1024;
/** The holder core's lease takes while the sweep records an attempt's stall. */
const SWEEPER = "coordinator-sweep";

type Refused = { ok: false; error: WorkerRefusal };
const refuse = (
  code: WorkerRefusal["code"],
  message: string,
  extra: Partial<WorkerRefusal> = {},
): Refused => ({ ok: false, error: { code, message, ...extra } });
const ok = <T>(value: T) => ({ ok: true as const, value });

export const leaseIdOf = (runId: string, stage: StageInstance, fence: Fence): LeaseId =>
  `${runId}:${stage.id}:${stage.attempt}:g${fence.generation}e${fence.epoch}`;

const same = (a: StageInstance, b: StageInstance) => a.id === b.id && a.attempt === b.attempt;

/** ADR-0018's hard cap: the attempt's time limit plus ten minutes, or six hours without one. */
const hardCap = (from: number, request: AgentStageRequest) =>
  from +
  (request.limits.maxMinutes === undefined
    ? 6 * 3_600_000
    : request.limits.maxMinutes * 60_000 + 600_000);

/** A frozen session's push records, and what they prove. */
type Evidence = { pushes: GitPushRecord[]; frozen: boolean; complete: boolean };

/** factory-net's sign that it stopped keeping records (`record_limit: N updates omitted`). */
const omitted = (p: GitPushRecord) =>
  p.ref === "[omitted]" || (p.reason ?? "").startsWith("record_limit");

/** Evidence a head may be taken from: frozen, so nothing lands after it, and with every record. */
const trustworthy = (e: Evidence) => e.frozen && e.complete;

const lastPush = (pushes: readonly GitPushRecord[], ref: string) =>
  [...pushes].reverse().find((p) => p.ref === ref && p.accepted);

export function createDispatcher(options: DispatcherOptions) {
  const { engine } = options;
  const core = engine.core;
  const store = engine.options.store;
  const records = leaseRecords(store);
  const clock = engine.clock;
  const ttl = options.leaseTtlMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.floor(ttl / 3));
  const access = options.access ?? {};
  const onError = (e: unknown) => options.onError?.(e);
  const grants = new Map<NodeId, WorkerGrant>();
  const welcomed = new Map<NodeId, { hello: WorkerHello; pools: readonly string[] }>();
  /** Assignments answered, by worker and claim id, until the lease's first renewal. */
  const replies = new Map<string, Promise<Result<AttemptAssignment | null, WorkerRefusal>>>();
  /** Runs with a grant in progress, so two claims never grant one attempt. */
  const granting = new Map<string, string>();
  /** Reports in progress, by lease id: one at a time per lease. */
  const reporting = new Map<string, Promise<unknown>>();
  const waiters = new Set<() => void>();

  function kick() {
    for (const wake of [...waiters]) wake();
  }

  /** A lease that ended or was renewed needs its assignment reply no more. */
  const forget = (record: AccessRecord) =>
    replies.delete(JSON.stringify([record.worker, record.claimId]));

  // ── Leases ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Whether `fence` is the stream's current lease, without renewing it: core's lease row, read
   * as core's `permits` reads it (`packages/core/src/leases.ts`).
   */
  async function live(fence: Fence): Promise<{ live: boolean; expires: number }> {
    return store.transaction(async (tx) => {
      const raw = await tx.get("lease", fence.stream);
      if (raw === undefined) return { live: false, expires: 0 };
      const lease = JSON.parse(raw) as Fence & { expires: number; grantedAt?: number };
      const generation = Number((await tx.get("clock", "generation")) ?? 1);
      const now = clock();
      const held =
        lease.holder === fence.holder &&
        lease.epoch === fence.epoch &&
        lease.generation === fence.generation &&
        lease.generation === generation &&
        lease.expires > now &&
        (lease.grantedAt === undefined || now >= lease.grantedAt);
      return { live: held, expires: held ? lease.expires : 0 };
    });
  }

  function current(v: RunView | null, record: AccessRecord) {
    const cur = v?.current;
    return (
      !!v &&
      !TERMINAL.has(v.status) &&
      cur?.kind === "agent" &&
      same(cur.stage, record.stage) &&
      cur.lease?.leaseId === record.leaseId
    );
  }

  /** Why a lease isn't current any more, for `stale_fence`. */
  async function staleReason(record: AccessRecord): Promise<NonNullable<WorkerRefusal["reason"]>> {
    if (record.closed?.why === "released" || record.closed?.why === "failed") return "released";
    if (record.closed?.why === "canceled") return "canceled";
    const leases = await records.attempt(record.runId, record.stage);
    if (leases.indexOf(record.leaseId) < leases.length - 1) return "reclaimed";
    const v = await engine.view(record.runId);
    if (!v || TERMINAL.has(v.status) || v.current.kind !== "agent") return "canceled";
    return "expired";
  }

  async function stale(record: AccessRecord | undefined, message: string): Promise<Refused> {
    if (!record) return refuse("stale_fence", message, { reason: "expired" });
    return refuse("stale_fence", message, { reason: await staleReason(record) });
  }

  // ── Access ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Opens the lease's access. Each grant's id is kept in the lease's record as it is opened, the
   * data-plane grant's before it is installed (its id is ours, so an install whose answer was lost
   * is revoked too); on any failure the caller closes the lease, which revokes what the record
   * names and keeps retrying what it couldn't revoke.
   */
  async function openAccess(
    record: AccessRecord,
    grant: WorkerGrant,
    expiresAt: number,
  ): Promise<Result<AttemptAccess>> {
    const { request, leaseId, cap } = record;
    let git: GitSession | undefined;
    let model: { id: string; token: string; expiresAt: number } | undefined;
    const failed = (step: string, error: { code: string; message: string }) => ({
      ok: false as const,
      error: { code: error.code, message: `${step}: ${error.message}` },
    });
    try {
      if (access.git) {
        const g = access.git;
        const opened = await g.proxy.open({
          runId: request.runId,
          stage: request.stage,
          repo: request.repo.slug,
          upstream: request.repo.cloneUrl,
          pushRefs: request.pushRef ? [request.pushRef] : [],
          credential: (signal) => g.credential(request.repo.slug, signal),
          expiresAt: Math.min(expiresAt + ttl, cap),
          maxExpiresAt: cap,
          reach: g.reach(request, grant),
        });
        if (!opened.ok) return failed("open the git session", opened.error);
        git = opened.value;
        await records.update(leaseId, (r) => ({
          ...r,
          git: { sessionId: opened.value.id, frozen: false },
        }));
      }
      if (access.model) {
        const minted = await access.model.mint({
          runId: request.runId,
          leaseId,
          stage: request.stage,
          expiresAt: Math.min(expiresAt, cap),
          cap,
        });
        if (!minted.ok) return failed("mint the model token", minted.error);
        model = minted.value;
        await records.update(leaseId, (r) => ({ ...r, model: { id: minted.value.id } }));
      }
      if (grant.relay && access.dataPlane) {
        const id = `dp:${leaseId}`;
        await records.update(leaseId, (r) => ({ ...r, dataPlane: { grantId: id } }));
        const installed = await access.dataPlane.installGrant({
          id,
          peerId: grant.key,
          expiresAt: Math.min(expiresAt, cap),
          // Without it factory-net fixes the grant's expiry, and no renewal could move it.
          maxExpiresAt: cap,
          ...(git ? { gitSessionId: git.id } : {}),
          ...(model ? { modelToken: model.token } : {}),
        });
        if (!installed.ok) return failed("install the data-plane grant", installed.error);
      }
    } catch (error) {
      return failed("open the lease's access", {
        code: "access_failed",
        message: errorText(error),
      });
    }
    return ok({
      ...(git ? { git } : {}),
      ...(model ? { model: { token: model.token, expiresAt: model.expiresAt } } : {}),
    });
  }

  /** Moves every grant of a renewed lease later, within the cap. Failures are reported only. */
  async function extendAccess(record: AccessRecord, expiresAt: number) {
    const until = Math.min(expiresAt, record.cap);
    const steps: Promise<unknown>[] = [];
    if (record.git && access.git?.proxy.extend)
      steps.push(
        access.git.proxy.extend(record.git.sessionId, Math.min(expiresAt + ttl, record.cap)),
      );
    if (record.dataPlane && access.dataPlane)
      steps.push(access.dataPlane.renewGrant(record.dataPlane.grantId, until));
    if (record.model && access.model?.renew) steps.push(access.model.renew(record.model.id, until));
    if (access.broker)
      steps.push(
        Promise.resolve(
          access.broker.renewLease(record.runId, record.leaseId, Math.floor(until / 1000)),
        ),
      );
    for (const r of await Promise.allSettled(steps)) {
      if (r.status === "rejected") onError(r.reason);
      else if (r.value && typeof r.value === "object" && "ok" in r.value && r.value.ok === false)
        onError(
          new Error(`${record.leaseId}: a grant wasn't extended: ${JSON.stringify(r.value)}`),
        );
    }
  }

  /** A grant answer that says it wasn't done. `not_found`: it is gone already. */
  const refused = (value: unknown) =>
    !!value &&
    typeof value === "object" &&
    "ok" in value &&
    value.ok === false &&
    (value as { error?: { code?: unknown } }).error?.code !== "not_found";

  /**
   * Revokes the lease's grants (`only`: those named), and returns the ones whose revocation
   * failed: each lapses on its own clock anyway, but a failed one is kept and retried (H7).
   */
  async function revoke(record: AccessRecord, only?: readonly GrantKind[]): Promise<GrantKind[]> {
    const steps: [GrantKind, () => Promise<unknown>][] = [];
    const want = (kind: GrantKind) => only === undefined || only.includes(kind);
    const git = access.git;
    const model = access.model;
    const plane = access.dataPlane;
    const broker = access.broker;
    if (record.git && git && want("git")) {
      const id = record.git.sessionId;
      steps.push(["git", () => git.proxy.close(id)]);
    }
    if (record.model && model && want("model")) {
      const id = record.model.id;
      steps.push(["model", () => model.revoke(id)]);
    }
    if (record.dataPlane && plane && want("dataPlane")) {
      const id = record.dataPlane.grantId;
      steps.push(["dataPlane", () => plane.revokeGrant(id)]);
    }
    if (broker && want("broker"))
      steps.push(["broker", () => broker.revokeLease(record.runId, record.leaseId)]);
    const settled = await Promise.allSettled(steps.map(([, step]) => Promise.resolve().then(step)));
    const failed: GrantKind[] = [];
    settled.forEach((r, i) => {
      const kind = (steps[i] as [GrantKind, unknown])[0];
      if (r.status === "rejected") {
        onError(r.reason);
        failed.push(kind);
      } else if (refused(r.value)) {
        onError(new Error(`${record.leaseId}: ${kind} wasn't revoked: ${JSON.stringify(r.value)}`));
        failed.push(kind);
      }
    });
    return failed;
  }

  /** Marks a lease closed with the grants still to revoke; closed once, its first reason kept. */
  async function closed(
    leaseId: string,
    why: NonNullable<AccessRecord["closed"]>["why"],
    unrevoked: GrantKind[],
  ) {
    await records.update(leaseId, (r) => {
      const { unrevoked: _old, ...rest } = r;
      return {
        ...rest,
        closed: r.closed ?? { at: clock(), why },
        ...(unrevoked.length > 0 ? { unrevoked } : {}),
      };
    });
  }

  /**
   * Retries the revocations that failed. Past the hard cap (and the session's one TTL after it)
   * every grant has lapsed on its own clock, so nothing is left to retry.
   */
  async function retryRevocations() {
    for (const rec of await records.unrevoked()) {
      const left = clock() >= rec.cap + ttl ? [] : await revoke(rec, rec.unrevoked ?? []);
      await records.update(rec.leaseId, (r) => {
        const { unrevoked: _old, ...rest } = r;
        return left.length > 0 ? { ...rest, unrevoked: left } : rest;
      });
    }
  }

  /**
   * Freezes the lease's session (no push lands after it) and keeps its push records, with what
   * the evidence is worth: `frozen` only when the proxy froze the session, `complete` only when
   * the proxy kept every record (factory-net keeps 256 per session and then appends one marked
   * `record_limit`, so a later push could be missing and an older head look like the last one).
   */
  async function freezeAndSnapshot(
    record: AccessRecord,
  ): Promise<Result<Evidence | undefined, WorkerRefusal>> {
    const proxy = access.git?.proxy;
    if (!record.git || !proxy) return ok(undefined);
    const sessionId = record.git.sessionId;
    let frozen = record.git.frozen;
    if (!frozen && proxy.freeze) {
      const done = await proxy.freeze(sessionId);
      if (!done.ok)
        return refuse("unavailable", `can't freeze the git session: ${done.error.message}`, {
          retryAfterMs: heartbeatMs,
        });
      frozen = true;
      await records.update(record.leaseId, (r) =>
        r.git ? { ...r, git: { ...r.git, frozen: true } } : r,
      );
    }
    const pushes = await proxy.pushes(sessionId);
    if (!pushes.ok)
      return refuse("unavailable", `can't read the push records: ${pushes.error.message}`, {
        retryAfterMs: heartbeatMs,
      });
    const at = clock();
    await records.update(record.leaseId, (r) => ({ ...r, snapshot: { pushes: pushes.value, at } }));
    return ok({ pushes: pushes.value, frozen, complete: !pushes.value.some(omitted) });
  }

  /**
   * Closes a lease's access. A live lease's session is frozen and snapshotted first, and its last
   * accepted push becomes the run's head, if the evidence is complete and the lease was still
   * live once the freeze finished (a slow freeze can outlast it); an ended lease's pushes never
   * do. A grant whose revocation fails is kept, and the sweep retries it.
   */
  async function close(
    record: AccessRecord,
    why: NonNullable<AccessRecord["closed"]>["why"],
    wasLive: boolean,
  ) {
    if (wasLive && record.request.pushRef) {
      const snapshot = await freezeAndSnapshot(record);
      const evidence = snapshot.ok ? snapshot.value : undefined;
      const push =
        evidence && trustworthy(evidence)
          ? lastPush(evidence.pushes, record.request.pushRef)
          : undefined;
      if (push && record.git && (await live(record.fence)).live)
        await records.acceptHead({
          runId: record.runId,
          ref: push.ref,
          sha: push.newSha,
          leaseId: record.leaseId,
          sessionId: record.git.sessionId,
          push,
        });
    }
    const failed = await revoke(record);
    await closed(record.leaseId, why, failed);
    forget(record);
  }

  /** The run's accepted head for `ref`: a recorded report's, or a live lease's close. */
  function acceptedHead(runId: string, ref: string) {
    return records.head(
      runId,
      ref,
      async (leaseId) => (await core.receipt(`outcome:${leaseId}`)) !== undefined,
    );
  }

  // ── Claims ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Whether `pool` is one this worker may serve now: the pools it was welcomed for, intersected
   * with the grant the transport proved for this very call (H8), so a pool removed from its grant
   * after hello is never claimed from.
   */
  function fits(
    grant: WorkerGrant,
    said: { hello: WorkerHello; pools: readonly string[] },
    pool: ReturnType<typeof agentPool>,
  ) {
    const pools = said.pools;
    if (!pools.includes("*") && !pools.includes(pool.name)) return false;
    if (grant.pools !== "*" && !grant.pools.includes(pool.name)) return false;
    const tags = pool.spec?.worker_tags ?? [];
    if (grant.tags !== "*" && !tags.every((t) => grant.tags.includes(t))) return false;
    const providers = said.hello.providers;
    if (
      !providers.includes("*") &&
      !(pool.spec?.providers ?? []).some((p) => providers.includes(p.type))
    )
      return false;
    const harnesses = said.hello.harnesses;
    return harnesses.includes("*") || harnesses.includes(pool.harness);
  }

  /** Leases open per pool, with the grants in progress that have no record yet. */
  async function openPerPool() {
    const counts = new Map<string, number>();
    const open = await records.open();
    const recorded = new Set(open.map((r) => r.runId));
    for (const r of open) counts.set(r.pool, (counts.get(r.pool) ?? 0) + 1);
    for (const [runId, pool] of granting)
      if (!recorded.has(runId)) counts.set(pool, (counts.get(pool) ?? 0) + 1);
    return counts;
  }

  /**
   * Admission, one at a time: the pool's count is read and its slot reserved (`granting`) with no
   * other admission between the two (H5), so two claims never both take a pool's last slot. The
   * slot stays reserved until the grant's record counts it, and is released if the grant fails.
   */
  let admitting: Promise<unknown> = Promise.resolve();
  function reserve(runId: string, pool: ReturnType<typeof agentPool>): Promise<boolean> {
    const run = admitting.then(async () => {
      if (granting.has(runId)) return false;
      if (pool.limit !== undefined && ((await openPerPool()).get(pool.name) ?? 0) >= pool.limit)
        return false;
      granting.set(runId, pool.name);
      return true;
    });
    admitting = run.catch(() => {});
    return run;
  }

  /** Grants one ready attempt to `worker`, or says why it can't; undefined: none is ready. */
  async function grantOne(
    worker: NodeId,
    said: { hello: WorkerHello; pools: readonly string[] },
    claimId: string,
  ): Promise<Result<AttemptAssignment, WorkerRefusal> | undefined> {
    // The grant as the transport proved it for the latest call, read again on every look.
    const grant = grants.get(worker);
    if (!grant) return refuse("not_allowed", `${worker} holds no worker grant here.`);
    const authority = await core.authority();
    if (authority.state !== "coordinator")
      return refuse("not_coordinator", "This node is a replica; claim from its coordinator.", {
        ...(authority.following ? { coordinator: authority.following.coordinator } : {}),
      });
    for (const runId of await engine.active()) {
      if (granting.has(runId)) continue;
      let v = await engine.view(runId);
      if (v && !engine.config(v.configDigest)) v = await engine.prepare(runId);
      const cur = v?.current;
      if (!v || TERMINAL.has(v.status) || cur?.kind !== "agent" || cur.phase !== "ready") continue;
      let pool: ReturnType<typeof agentPool>;
      try {
        pool = agentPool(engine, v, cur);
      } catch {
        continue;
      }
      if (!fits(grant, said, pool)) continue;
      if (!(await reserve(runId, pool))) continue;
      try {
        const granted = await grantAttempt(worker, grant, claimId, v, cur, pool.name);
        if (granted) return granted;
      } finally {
        granting.delete(runId);
      }
    }
    return undefined;
  }

  async function grantAttempt(
    worker: NodeId,
    grant: WorkerGrant,
    claimId: string,
    v: RunView,
    cur: AgentCurrent,
    pool: string,
  ): Promise<Result<AttemptAssignment, WorkerRefusal> | undefined> {
    const stream = runStream(v.runId);
    const claimed = await core.leases.claim(stream, worker, ttl);
    if (!claimed.ok)
      return claimed.error === "not-authority"
        ? refuse("not_coordinator", "This node no longer grants leases.")
        : undefined;
    const lease = claimed.lease;
    const fence: Fence = {
      stream,
      holder: lease.holder,
      epoch: lease.epoch,
      generation: lease.generation,
    };
    const leaseId = leaseIdOf(v.runId, cur.stage, fence);
    const granted = await engine.handle({
      key: `lease:${leaseId}`,
      stream,
      actor: SYSTEM.scheduler,
      body: {
        type: "lease_granted",
        stage: cur.stage,
        leaseId,
        epoch: lease.epoch,
        worker,
        expiresAt: lease.expires,
        // lease.granted requires at least one second.
        heartbeatSeconds: Math.max(1, Math.round(heartbeatMs / 1000)),
      },
    });
    if (!granted.ok || granted.ids.length === 0) {
      await core.leases.release(fence);
      return undefined;
    }
    const fresh = (await engine.view(v.runId)) ?? v;
    const attempt = fresh.current.kind === "agent" ? fresh.current : cur;
    // Preparing the request (the repository's base, the inputs) can take a while: the lease is
    // renewed meanwhile, and checked once more before anything is handed out.
    let lost = false;
    let expires = lease.expires;
    const controller = new AbortController();
    const renew = async () => {
      if (lost) return false;
      const renewed = await core.leases.renew(fence, ttl);
      if (!renewed.ok) {
        lost = true;
        controller.abort();
        return false;
      }
      expires = renewed.lease.expires;
      return true;
    };
    const keepAlive = setInterval(() => void renew().catch(onError), heartbeatMs);
    options.onPreparing?.(worker);
    let built: Result<AgentStageRequest>;
    try {
      built = await buildRequest(engine, options.resolveRepo, fresh, attempt, controller.signal);
    } catch (error) {
      // Aborted because the lease was lost: nothing of this attempt is the run's.
      if (lost) return undefined;
      built = {
        ok: false,
        error: {
          code: error instanceof AgentIOTimeout ? error.code : "request_failed",
          message: errorText(error),
        },
      };
    } finally {
      clearInterval(keepAlive);
    }
    if (!(await renew())) return undefined;
    if (!built.ok) {
      // As in Phase 1: an attempt whose request can't be built fails, and may be retried.
      const outcome = {
        kind: "failed",
        error: built.error,
        retryable: true,
        usage: { costUsd: 0 },
      };
      const recorded = await engine.handle(
        {
          key: `outcome:${leaseId}`,
          stream,
          actor: SYSTEM.scheduler,
          body: {
            type: "agent_outcome",
            stage: attempt.stage,
            leaseId,
            outcome,
          } as unknown as Json,
        },
        fence,
      );
      await core.leases.release(fence);
      if (!recorded.ok)
        onError(new Error(`outcome for ${leaseId} not recorded: ${recorded.error}`));
      return undefined;
    }
    const request = built.value;
    const now = clock();
    const record: AccessRecord = {
      leaseId,
      fence,
      worker,
      claimId,
      runId: v.runId,
      stage: attempt.stage,
      pool,
      request,
      grantedAt: now,
      cap: hardCap(now, request),
      trusted: grant.trusted,
      renewed: false,
    };
    await records.granted(record);
    const opened = await openAccess(record, grant, expires);
    if (!opened.ok) {
      await close((await records.get(leaseId)) ?? record, "failed", false);
      await engine.handle({
        key: `release:${leaseId}`,
        stream,
        actor: SYSTEM.scheduler,
        body: { type: "lease_released", stage: attempt.stage, leaseId },
      });
      await core.leases.release(fence);
      return refuse(
        "unavailable",
        `The attempt's access couldn't be granted: ${opened.error.message}`,
        {
          retryAfterMs: heartbeatMs,
        },
      );
    }
    const leaseGrant: LeaseGrant = {
      leaseId,
      fence,
      expiresAt: expires,
      ttlMs: ttl,
      remainingMs: Math.max(0, expires - clock()),
      heartbeatMs,
    };
    return ok({ claimId, lease: leaseGrant, request, access: opened.value });
  }

  /** A claim retried with an id this process answered: the same assignment, while it is live. */
  async function answerAgain(
    worker: NodeId,
    answer: Result<AttemptAssignment | null, WorkerRefusal>,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
    if (!answer.ok || answer.value === null) return answer;
    const a = answer.value;
    const state = await live(a.lease.fence);
    // The live fence first: an ended lease's credentials are never handed out again.
    if (!state.live || a.lease.fence.holder !== worker)
      return stale(await records.get(a.lease.leaseId), "The claimed lease has ended.");
    return ok({
      ...a,
      lease: {
        ...a.lease,
        expiresAt: state.expires,
        remainingMs: Math.max(0, state.expires - clock()),
      },
    });
  }

  /**
   * A claim retried with an id answered before this process started: its reply (with the
   * session's and token's secrets) didn't survive. If the worker never renewed the lease it never
   * had the assignment, so nothing ran: revoke the access, release the lease, and the attempt is
   * offered again at once.
   */
  async function claimedBefore(record: AccessRecord): Promise<Refused> {
    if (record.renewed || record.closed)
      return stale(record, "That claim was answered before; its lease isn't claimable again.");
    const state = await live(record.fence);
    await close(record, "released", false);
    if (state.live) {
      await engine.handle({
        key: `release:${record.leaseId}`,
        stream: record.fence.stream,
        actor: SYSTEM.scheduler,
        body: { type: "lease_released", stage: record.stage, leaseId: record.leaseId },
      });
      await core.leases.release(record.fence);
      kick();
    }
    return refuse("stale_fence", "The coordinator restarted before this claim's reply arrived.", {
      reason: "released",
    });
  }

  async function longPoll(
    worker: NodeId,
    said: { hello: WorkerHello; pools: readonly string[] },
    claim: WorkClaim,
    signal: AbortSignal,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
    const waitMs = Math.max(0, Math.min(Number(claim.waitMs) || 0, MAX_WAIT_MS));
    const until = Date.now() + waitMs;
    // A claim may ask for fewer pools than the welcome's, never more.
    const asked = Array.isArray(claim.pools)
      ? {
          ...said,
          pools: said.pools.includes("*")
            ? claim.pools
            : said.pools.filter((p) => claim.pools?.includes(p)),
        }
      : said;
    for (;;) {
      if (!(claim.free >= 1)) return ok(null);
      const granted = await grantOne(worker, asked, claim.claimId);
      if (granted) return granted;
      const left = until - Date.now();
      if (signal.aborted || left <= 0) return ok(null);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, options.pollMs ?? 250));
        waiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  // ── Reports ────────────────────────────────────────────────────────────────────────────────

  /** A stale report: recorded as a conflict when another lease ran the attempt meanwhile. */
  async function staleReport(record: AccessRecord): Promise<Refused> {
    const leases = await records.attempt(record.runId, record.stage);
    const at = leases.indexOf(record.leaseId);
    const later = at < 0 ? undefined : leases.slice(at + 1).at(-1);
    if (later !== undefined) {
      const conflict = await engine.handle({
        key: `conflict:${record.leaseId}:${later}`,
        stream: record.fence.stream,
        actor: SYSTEM.coordinator,
        body: {
          type: "lease_conflict",
          stage: record.stage,
          leaseIds: [record.leaseId, later],
        } as unknown as Json,
      });
      if (!conflict.ok)
        onError(new Error(`conflict for ${record.leaseId} not recorded: ${conflict.error}`));
      return refuse("stale_fence", "Another lease ran this attempt; the report is refused.", {
        reason: "reclaimed",
      });
    }
    return stale(record, "The lease has ended; the report is refused.");
  }

  /**
   * The `git/change` the coordinator builds itself, or why the reported one differs. Its head
   * comes from the coordinator's own evidence, never from the report (H6): the lease's frozen,
   * complete push records, or, when they show this session accepted no push at all, the run's
   * accepted head. Only the one-process worker without a coordinator-held session (Phase 1's
   * path, where the executor opened its own) is taken at its word.
   */
  async function checkChange(
    record: AccessRecord,
    artifact: ProducedArtifact,
    evidence: Evidence | undefined,
  ): Promise<Result<ProducedArtifact, WorkerRefusal>> {
    const { request } = record;
    const git = artifact.git;
    if (!git) return refuse("invalid_report", `${artifact.name} has no git pointer.`);
    if (!request.pushRef)
      return refuse("invalid_report", `${artifact.name}: this attempt may not push a change.`);
    let headSha = git.headSha;
    if (evidence === undefined) {
      if (!record.trusted)
        return refuse(
          "invalid_report",
          `${artifact.name}: this lease has no git session at the coordinator, so its head can't be checked.`,
        );
    } else {
      if (!evidence.frozen)
        return refuse(
          "invalid_report",
          `${artifact.name}: the git proxy can't freeze this lease's session, so its push records can't be trusted.`,
        );
      if (!evidence.complete)
        return refuse(
          "invalid_report",
          `${artifact.name}: the git proxy omitted some of this session's push records, so its last push isn't known.`,
        );
      const push = lastPush(evidence.pushes, request.pushRef);
      // This session accepted no push: the head an earlier lease pushed (Phase 1's resume path,
      // where the agent's head is unchanged and the executor confirmed the remote tip).
      const fresh = !evidence.pushes.some((p) => p.accepted);
      const head =
        push?.newSha ??
        (fresh ? (await acceptedHead(record.runId, request.pushRef))?.sha : undefined);
      if (head === undefined)
        return refuse(
          "invalid_report",
          `${artifact.name}: nothing was pushed to ${request.pushRef}, and the run has no accepted head there.`,
        );
      headSha = head;
    }
    const expected: GitChange = {
      repo: request.repo.slug,
      ref: request.pushRef,
      baseRef: request.repo.baseRef,
      baseSha: request.repo.baseSha,
      headSha,
    };
    for (const field of ["repo", "ref", "baseRef", "baseSha", "headSha"] as const)
      if (git[field] !== expected[field])
        return refuse(
          "invalid_report",
          `${artifact.name}'s ${field} is ${String(git[field]).slice(0, 200)}, not ${expected[field]}.`,
        );
    return ok({ ...artifact, git: expected, hash: gitChangeHash(expected) });
  }

  async function checkBlobs(record: AccessRecord, outcome: AgentStageOutcome) {
    if (record.trusted) return undefined;
    for (const blob of outcomeBlobs(outcome)) {
      const upload = await records.uploaded(record.leaseId, blob.hash);
      if (!upload || (blob.sizeBytes !== undefined && upload.sizeBytes !== blob.sizeBytes))
        return refuse(
          "blob_missing",
          `${blob.what} (${blob.hash}) has no upload under this lease.`,
        );
    }
    return undefined;
  }

  async function record(
    rec: AccessRecord,
    sent: AttemptReport,
    digest: string,
  ): Promise<Result<ReportAccepted, WorkerRefusal>> {
    const { fence, leaseId } = rec;
    const stream = fence.stream;
    if (!validOutcome(sent.outcome))
      return refuse("invalid_report", "The report's outcome doesn't validate.");
    if (canonical(sent).length > REPORT_BYTES)
      return refuse("invalid_report", "The report is larger than a request may be.");
    // The fence first, renewed: a new report needs a live lease, kept alive while it is checked.
    const first = await core.leases.renew(fence, ttl);
    if (!first.ok) return staleReport(rec);
    let lost = false;
    const controller = new AbortController();
    const finalizing = setInterval(() => {
      void core.leases
        .renew(fence, ttl)
        .then((r) => {
          if (!r.ok && !lost) {
            lost = true;
            controller.abort();
          }
        })
        .catch(onError);
    }, heartbeatMs);
    try {
      const snapshot = await freezeAndSnapshot(rec);
      if (!snapshot.ok) return snapshot;
      // Frozen while live: every push in the snapshot was made under this lease.
      if (!(await live(fence)).live) return staleReport(rec);
      const missing = await checkBlobs(rec, sent.outcome);
      if (missing) return missing;
      let outcome = sent.outcome;
      const evidence = snapshot.value;
      const checkGit = !rec.trusted || evidence !== undefined;
      if (outcome.kind === "submitted" && checkGit) {
        const artifacts: ProducedArtifact[] = [];
        for (const a of outcome.artifacts) {
          if (a.type !== "git/change") {
            artifacts.push(a);
            continue;
          }
          const checked = await checkChange(rec, a, evidence);
          if (!checked.ok) return checked;
          artifacts.push(checked.value);
        }
        outcome = { ...outcome, artifacts };
      }
      // Only trustworthy evidence names the head this report makes the run's.
      const push =
        rec.request.pushRef && evidence && trustworthy(evidence)
          ? lastPush(evidence.pushes, rec.request.pushRef)
          : undefined;
      if (push && rec.git)
        await records.pendingHead({
          runId: rec.runId,
          ref: push.ref,
          sha: push.newSha,
          leaseId,
          sessionId: rec.git.sessionId,
          push,
        });
      let settlement: Awaited<ReturnType<typeof toBody>>;
      try {
        settlement = await agentIO(
          "outcome_timeout",
          "prepare attempt outcome",
          controller.signal,
          () => toBody(engine, outcome),
        );
      } catch (error) {
        if (controller.signal.aborted) return staleReport(rec);
        if (!(error instanceof AgentIOTimeout)) throw error;
        settlement = {
          body: {
            kind: "failed",
            error: { code: error.code, message: error.message },
            retryable: true,
            usage: outcome.usage,
          },
        };
      }
      const { body, change } = settlement;
      const handled = await engine.handle(
        {
          key: `outcome:${leaseId}`,
          stream,
          actor: SYSTEM.scheduler,
          body: {
            type: "agent_outcome",
            stage: rec.stage,
            leaseId,
            outcome: body,
            ...(change ? { change } : {}),
          } as unknown as Json,
        },
        fence,
        { digest: digest as Sha256 },
      );
      if (push) await records.settleHead(rec.runId, push.ref, leaseId, handled.ok);
      if (!handled.ok) {
        if (handled.error === "stale-fence") return staleReport(rec);
        if (handled.error === "key-conflict")
          return refuse("invalid_report", "A different report was recorded for this lease.");
        if (handled.error === "not-authority")
          return refuse("not_coordinator", "This node no longer records reports.");
        if (handled.error === "too-large")
          return refuse("invalid_report", "The report makes a commit larger than the log takes.");
        return refuse("unavailable", `The report can't be recorded now (${handled.error}).`, {
          retryAfterMs: heartbeatMs,
        });
      }
      // Recorded: the session closes (its snapshot stays), and every grant goes.
      forget(rec);
      await closed(leaseId, "reported", await revoke(rec));
      await core.leases.release(fence);
      return ok({ leaseId, duplicate: false });
    } finally {
      clearInterval(finalizing);
    }
  }

  /**
   * The lease `fence` names, when it is `worker`'s (H1): the caller is the fence's holder, and the
   * record matches every field of the fence and names the caller. Undefined: no lease this
   * dispatcher granted (or another worker's lease under the same epoch, which is never touched).
   */
  async function own(
    worker: NodeId,
    fence: Fence,
  ): Promise<Result<AccessRecord | undefined, WorkerRefusal>> {
    if (fence.holder !== worker) return refuse("not_allowed", "That lease is another worker's.");
    const rec = await records.byFence(fence);
    if (rec && (rec.worker !== worker || !sameFence(rec.fence, fence)))
      return refuse("not_allowed", "That lease is another worker's.");
    return ok(rec);
  }

  // ── The service ────────────────────────────────────────────────────────────────────────────

  const service: WorkerService = {
    async hello(worker, hello) {
      const grant = grants.get(worker);
      if (!grant) return refuse("not_allowed", `${worker} holds no worker grant here.`);
      if (hello.protocol !== 1)
        return refuse(
          "not_allowed",
          `This coordinator speaks worker protocol 1, not ${hello.protocol}.`,
        );
      const authority = await core.authority();
      if (authority.state !== "coordinator")
        return refuse("not_coordinator", "This node is a replica.", {
          ...(authority.following ? { coordinator: authority.following.coordinator } : {}),
        });
      // A person's machine runs nothing whose sandbox could reach the browser API as its owner.
      const providers = Array.isArray(hello.providers) ? hello.providers : [];
      const open = providers.filter((p) => !DEFAULT_DENY.has(p));
      if (grant.person && open.length > 0)
        return refuse(
          "not_allowed",
          `A person's own machine may offer only default-deny sandbox providers (docker, ssh), not ${open.join(", ")}; use a tagged node.`,
        );
      // Pools and tags come from the grant, never from hello (H8).
      const offered = Array.isArray(hello.pools) ? hello.pools : [];
      const pools = grant.pools === "*" ? offered : offered.filter((p) => grant.pools.includes(p));
      if (pools.length === 0)
        return refuse("not_allowed", `${worker}'s grant allows none of the pools it offers.`);
      welcomed.set(worker, { hello, pools });
      kick();
      const welcome: WorkerWelcome = {
        coordinator: options.node ?? engine.options.node,
        epoch: authority.authority.epoch,
        pools,
        tags: grant.tags === "*" ? [] : [...grant.tags],
        leaseTtlMs: ttl,
        heartbeatMs,
        serverTime: clock(),
      };
      return ok(welcome);
    },

    async claim(worker, claim, signal) {
      const grant = grants.get(worker);
      const said = welcomed.get(worker);
      if (!grant || !said)
        return refuse(
          "not_allowed",
          "This coordinator hasn't welcomed the worker: say hello first.",
        );
      if (typeof claim.claimId !== "string" || claim.claimId === "")
        return refuse("not_allowed", "A claim needs a claim id.");
      const key = JSON.stringify([worker, claim.claimId]);
      const earlier = replies.get(key);
      if (earlier) return answerAgain(worker, await earlier);
      // The answer is installed before the first await (H5): a retry racing its original waits
      // for the same answer instead of claiming a second attempt under the same claim id.
      const answer = (async () => {
        const before = await records.byClaim(worker, claim.claimId);
        if (before) return claimedBefore(before);
        return longPoll(worker, said, claim, signal);
      })();
      replies.set(key, answer);
      let result: Result<AttemptAssignment | null, WorkerRefusal>;
      try {
        result = await answer;
      } catch (error) {
        if (replies.get(key) === answer) replies.delete(key);
        throw error;
      }
      // Only an assignment is kept, until its lease's first renewal.
      if ((!result.ok || result.value === null) && replies.get(key) === answer) replies.delete(key);
      return result;
    },

    async renew(worker, fence) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      const renewed = await core.leases.renew(fence, ttl);
      if (!renewed.ok) {
        if (renewed.error === "not-authority")
          return refuse("not_coordinator", "This node no longer renews leases.");
        if (rec && !rec.closed) await close(rec, "expired", false);
        return stale(rec, "The lease has ended.");
      }
      if (!rec) {
        // A lease this dispatcher never granted (one from before Phase 2): renewed, nothing more.
        return ok({
          leaseId: `${fence.stream}:g${fence.generation}e${fence.epoch}` as LeaseId,
          expiresAt: renewed.lease.expires,
          ttlMs: ttl,
        });
      }
      // The attempt isn't the run's any more (a cancel, a timeout): stop it, and its access goes.
      if (!current(await engine.view(rec.runId), rec)) {
        await close(rec, "canceled", true);
        await core.leases.release(fence);
        kick();
        return refuse("stale_fence", "The attempt is no longer the run's.", { reason: "canceled" });
      }
      if (!rec.renewed) {
        await records.update(rec.leaseId, (r) => ({ ...r, renewed: true }));
        forget(rec);
      }
      await extendAccess(rec, renewed.lease.expires);
      const renewal: LeaseRenewal = {
        leaseId: rec.leaseId,
        expiresAt: renewed.lease.expires,
        ttlMs: ttl,
      };
      return ok(renewal);
    },

    async pushes(worker, fence) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec || !(await live(fence)).live) return stale(rec, "The lease has ended.");
      const proxy = access.git?.proxy;
      if (!rec.git || !proxy) return refuse("not_allowed", "This lease has no git session.");
      const pushes = await proxy.pushes(rec.git.sessionId);
      if (!pushes.ok)
        return refuse("unavailable", `can't read the push records: ${pushes.error.message}`, {
          retryAfterMs: heartbeatMs,
        });
      const evidence: PushEvidence = {
        leaseId: rec.leaseId,
        sessionId: rec.git.sessionId,
        pushes: pushes.value,
        frozen: rec.git.frozen,
      };
      return ok(evidence);
    },

    async report(worker, fence, report) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec)
        return refuse("stale_fence", "This coordinator granted no such lease.", {
          reason: "expired",
        });
      const digest = requestDigest({ worker, fence, report });
      // One report at a time per lease, so a retry racing its original waits for its answer.
      const previous = reporting.get(rec.leaseId);
      const run = (async () => {
        await previous?.catch(() => {});
        // The receipt before the fence (ADR-0018): the same bytes get the first answer, even
        // after the lease ended; other bytes under this lease are refused.
        const receipt = await core.receipt(`outcome:${rec.leaseId}`);
        if (receipt)
          return receipt.request === digest && receipt.worker === worker
            ? ok({ leaseId: rec.leaseId, duplicate: true })
            : refuse("invalid_report", "A different report was recorded for this lease.");
        return record(rec, report, digest);
      })();
      reporting.set(rec.leaseId, run);
      try {
        const answer = await run;
        kick();
        return answer;
      } finally {
        if (reporting.get(rec.leaseId) === run) reporting.delete(rec.leaseId);
      }
    },

    async release(worker, fence, reason) {
      if (reason !== "shutdown")
        return refuse("not_allowed", "A lease is handed back only at shutdown.");
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!(await live(fence)).live) return stale(rec, "The lease has ended.");
      if (rec) await close(rec, "released", true);
      const leaseId =
        rec?.leaseId ?? (`${fence.stream}:g${fence.generation}e${fence.epoch}` as LeaseId);
      if (rec)
        await engine.handle({
          key: `release:${leaseId}`,
          stream: fence.stream,
          actor: SYSTEM.scheduler,
          body: { type: "lease_released", stage: rec.stage, leaseId },
        });
      await core.leases.release(fence);
      kick();
      const released: ReleaseAccepted = { leaseId };
      return ok(released);
    },
  };

  // ── Lease blobs (`WORKER_ROUTES.blob`) ──────────────────────────────────────────────────────

  async function leaseFor(worker: NodeId, fence: Fence) {
    const owned = await own(worker, fence);
    if (!owned.ok) return owned;
    const rec = owned.value;
    if (!rec || !(await live(fence)).live) return stale(rec, "The lease has ended.");
    return ok(rec);
  }

  const blobs = {
    /** A blob the lease's request names (its inputs, feedback, resume archive). */
    async read(
      worker: NodeId,
      fence: Fence,
      hash: string,
    ): Promise<Result<{ content: Uint8Array; mediaType: string } | null, WorkerRefusal>> {
      const rec = await leaseFor(worker, fence);
      if (!rec.ok) return rec;
      if (!requestBlobs(rec.value.request).has(hash))
        return refuse("not_allowed", "The lease's request doesn't name that blob.");
      return ok(await engine.options.blobs.get(hash));
    },
    /**
     * An output uploaded under the lease. Its bytes must hash to `hash`; every upload, of bytes
     * already held too, records a receipt the report is checked against.
     */
    async write(
      worker: NodeId,
      fence: Fence,
      hash: string,
      content: Uint8Array,
      mediaType: string,
    ): Promise<Result<LeaseUpload, WorkerRefusal>> {
      const rec = await leaseFor(worker, fence);
      if (!rec.ok) return rec;
      if (hashBytes(content) !== hash)
        return refuse("invalid_report", "The bytes don't hash to the blob's name.");
      const existing = (await engine.options.blobs.get(hash)) !== null;
      if (!existing) await engine.options.blobs.put(content, mediaType);
      const receipt: LeaseUpload = {
        leaseId: rec.value.leaseId,
        fence,
        hash: hash as Sha256,
        sizeBytes: content.byteLength,
        mediaType,
        existing,
        at: clock(),
      };
      await records.upload(receipt);
      return ok(receipt);
    },
  };

  // ── The sweep ──────────────────────────────────────────────────────────────────────────────

  /**
   * Reclaims attempts whose lease ran out, and revokes the access of every lease that is no
   * longer live. `skip`: leases a worker in this process is still running (it learns of a lost
   * lease from its own renewal). Returns whether it recorded anything.
   */
  async function sweep(opts: { skip?(leaseId: string): boolean } = {}): Promise<boolean> {
    const authority = await core.authority();
    if (authority.state !== "coordinator") return false;
    let did = false;
    for (const runId of await engine.active()) {
      const v = await engine.view(runId);
      const cur = v?.current;
      if (!v || cur?.kind !== "agent" || cur.phase !== "leased" || !cur.lease) continue;
      if (TERMINAL.has(v.status) || opts.skip?.(cur.lease.leaseId)) continue;
      const stream = runStream(runId);
      const claimed = await core.leases.claim(stream, SWEEPER, ttl);
      if (!claimed.ok) continue;
      const { lease } = claimed;
      const stalled = await engine.handle({
        key: `stall:${cur.lease.leaseId}`,
        stream,
        actor: SYSTEM.scheduler,
        body: { type: "lease_expired", stage: cur.stage, leaseId: cur.lease.leaseId },
      });
      await core.leases.release({
        stream,
        holder: lease.holder,
        epoch: lease.epoch,
        generation: lease.generation,
      });
      if (stalled.ok) did = true;
      const old = await records.get(cur.lease.leaseId);
      if (old && !old.closed) await close(old, "expired", false);
    }
    // Within one heartbeat of a lease's expiry, and at startup before the data plane opens. A
    // live lease is checked against the run too (H7): one whose attempt is no longer the run's (a
    // cancel) loses its access now, even if its worker has stopped renewing.
    for (const rec of await records.open()) {
      if (opts.skip?.(rec.leaseId) || granting.has(rec.runId) || reporting.has(rec.leaseId))
        continue;
      if (!(await live(rec.fence)).live) {
        await close(rec, "expired", false);
        continue;
      }
      if (current(await engine.view(rec.runId), rec)) continue;
      await close(rec, "canceled", true);
      await core.leases.release(rec.fence);
      kick();
    }
    await retryRevocations();
    if (did) kick();
    return did;
  }

  return {
    ...service,
    /** Who the transport proved a worker is, and what its grant allows. Called before each call. */
    admit(worker: NodeId, grant: WorkerGrant) {
      grants.set(worker, grant);
    },
    sweep,
    blobs,
    kick,
    acceptedHead,
    /** The durable record of a lease (tests, the node list). */
    lease: (leaseId: string) => records.get(leaseId),
  };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;

/** The shape of an outcome, as far as recording it needs; the decider checks the rest. */
export function validOutcome(o: unknown): o is AgentStageOutcome {
  if (typeof o !== "object" || o === null) return false;
  const x = o as Record<string, unknown>;
  const usage = x.usage as Record<string, unknown> | undefined;
  if (typeof usage !== "object" || usage === null || typeof usage.costUsd !== "number")
    return false;
  if (
    x.notes !== undefined &&
    !(Array.isArray(x.notes) && x.notes.every((n) => typeof n === "string"))
  )
    return false;
  const str = (v: unknown) => typeof v === "string";
  const ref = (v: unknown) =>
    v === undefined || (typeof v === "object" && v !== null && str((v as { hash?: unknown }).hash));
  switch (x.kind) {
    case "submitted":
      return (
        Array.isArray(x.artifacts) &&
        x.artifacts.every(
          (a) =>
            typeof a === "object" &&
            a !== null &&
            str((a as ProducedArtifact).name) &&
            str((a as ProducedArtifact).type) &&
            str((a as ProducedArtifact).hash),
        ) &&
        ref(x.transcript)
      );
    case "question":
      return (
        str(x.questionId) &&
        str(x.question) &&
        typeof x.resume === "object" &&
        x.resume !== null &&
        ref(x.transcript)
      );
    case "no_op":
      return str(x.reason) && ref(x.transcript);
    case "budget_exceeded":
      return ref(x.transcript);
    case "failed": {
      const e = x.error as Record<string, unknown> | undefined;
      return (
        typeof e === "object" &&
        e !== null &&
        str(e.code) &&
        str(e.message) &&
        typeof x.retryable === "boolean" &&
        ref(x.transcript)
      );
    }
    case "canceled":
      return true;
    default:
      return false;
  }
}
