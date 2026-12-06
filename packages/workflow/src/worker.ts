/**
 * The worker runner (ADR-0014): claims attempts from a `WorkerService`, runs each through the
 * `AgentStageExecutor` with heartbeats, and reports what it got. It writes no events: the
 * coordinator records what it reports. The same runner serves the one-process path (the service
 * is the dispatcher in this process) and `factory worker` (the service is the client over the
 * peer transport, `@agentrail/sync`).
 *
 * - **Claims** carry a claim id chosen here. A claim whose answer was lost is retried with the
 *   same id, so the coordinator answers it with the same assignment and the time left.
 * - **Its own deadline**, on the wall and monotonic clocks (worker-deadline.ts): the attempt stops
 *   when either passes, whatever the coordinator says. A reply after its deadline is released
 *   unrun. The one-process path has no deadline of its own: its clocks are the coordinator's, and
 *   a lost lease shows as a refused renewal.
 * - **Renewals** are the executor's heartbeats. A refused one (`stale_fence`) stops the attempt
 *   at once; one that can't reach the coordinator keeps it going until the deadline.
 * - **Reports** go through the local outbox: a report waits there while the coordinator is
 *   unreachable and is sent again byte for byte. A worker behind the relay uploads every blob the
 *   outcome names first, under the lease. A report sent again (from the outbox) goes first, with
 *   no uploads: if it landed, its receipt answers it even after the lease ended, when an upload
 *   would be refused (M1); only a `blob_missing` answer uploads the blobs and sends it once more.
 *   A refusal of a report from an attempt that had already lost its lease is expected; any other
 *   refusal is reported as an error.
 * - **Shutdown** hands every attempt back unfinished (`release`), so it runs again at once. A
 *   refused hand-back (a coordinator that may not write the log any more) is reported: that lease
 *   runs out on its own, and its attempt runs again after it. An ended lease needs no hand-back.
 * - **Git.** The executor's `GitProxy` is this runner's adapter: `open` returns the lease's
 *   session (its URL rewritten for the relay), `pushes` reads the lease's own push records
 *   through `WorkerService.pushes`, and `close` leaves the session to the coordinator.
 */
import { randomUUID } from "node:crypto";
import type { NodeId, StageInstance } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { plain } from "./canonical.ts";
import type {
  AgentStageExecutor,
  AgentStageOutcome,
  AttemptAssignment,
  BlobStore,
  GitProxy,
  Result,
  WorkerHello,
  WorkerRefusal,
  WorkerService,
  WorkerWelcome,
} from "./contract.ts";
import { errorText, outcomeBlobs, requestBlobs } from "./dispatch-request.ts";
import {
  type Instant,
  instant,
  type LeaseDeadline,
  leaseDeadline,
  leaseMargin,
  type WorkerClocks,
} from "./worker-deadline.ts";
import { memoryOutbox, type OutboxEntry, type WorkerOutbox } from "./worker-outbox.ts";
import { attemptPreview, type PreviewPublisher } from "./worker-preview.ts";
import { createWorkerSession } from "./worker-session.ts";

export type WorkerRunnerOptions = {
  service: WorkerService;
  /** This worker's node id, as the transport proves it (the one-process path: the scheduler's id). */
  worker: NodeId;
  executor: AgentStageExecutor;
  hello: WorkerHello;
  /**
   * Its own clocks, for the lease deadline. Default: `Date.now` and `performance.now`. `false`: no
   * deadline of its own (the one-process path, whose clocks are the coordinator's).
   */
  clocks?: WorkerClocks | false;
  /** The deadline's margin. Default: `leaseMargin(ttlMs)`. */
  marginMs?: number;
  outbox?: WorkerOutbox;
  /**
   * A worker behind the relay: the store its executor writes, and the coordinator's lease blobs
   * (`LeaseBlobs` in `@agentrail/sync`). The outcome's blobs are uploaded before each report, and
   * `blobs` reads the lease's inputs through it.
   */
  leaseBlobs?: { local: BlobStore; remote(fence: Fence): BlobStore };
  /** How long a claim may wait at the coordinator. Default 25 s; 0 asks without waiting. */
  claimWaitMs?: number;
  newId?(): string;
  previews?: PreviewPublisher;
  runReview?(
    assignment: import("./contract.ts").ReviewAssignment,
    firstSend: Instant,
    answerSend: Instant,
    signal: AbortSignal,
  ): Promise<void>;
  controlAttempt?(assignment: AttemptAssignment, signal: AbortSignal): Promise<void>;
  /** For attempts granted without a git session: Phase 1's own sessions, through this proxy. */
  gitProxy?: GitProxy;
  /** Rewrites a session's URL for the sandbox, to the relay's `/git/…` (ADR-0014). */
  gitRemote?(remoteUrl: string, leaseId: string): string;
  /** The first backoff after a refused hello or claim. Default 1 s, doubling to 30 s. */
  retryMs?: number;
  onError?(error: unknown): void;
  /** Timers, for tests that drive time. Default `setTimeout`/`clearTimeout`. */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
};

type Attempt = {
  assignment: AttemptAssignment;
  controller: AbortController;
  /** A renewal was refused or the deadline passed: whatever it reports will be refused. */
  lost: boolean;
  deadline?: LeaseDeadline;
  timer?: unknown;
  done: Promise<void>;
  previewExpires: number;
  renewals: number;
  armPreview?(): void;
};

/** The same attempt: a fanout's branches share a stage id and may share an attempt number. */
const same = (a: StageInstance, b: StageInstance) =>
  a.id === b.id && a.attempt === b.attempt && a.branch === b.branch;
const RETRY_CAP_MS = 30_000;

export function createWorkerRunner(options: WorkerRunnerOptions) {
  const { service, worker } = options;
  const onError = (e: unknown) => options.onError?.(e);
  const outbox = options.outbox ?? memoryOutbox();
  const newId = options.newId ?? (() => randomUUID());
  const timers = options.timers ?? {
    set: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const clocks =
    options.clocks === false
      ? undefined
      : (options.clocks ?? { wall: Date.now, monotonic: () => performance.now() });
  const at = (): Instant => (clocks ? instant(clocks) : { wall: 0, mono: 0 });
  const capacity = Math.max(0, options.hello.capacity.agents);
  const attempts = new Map<string, Attempt>();
  /** Reports being sent, by lease id, and releases of replies that came too late. */
  const sending = new Map<string, Promise<void>>();
  const releases = new Set<Promise<unknown>>();
  const slotWaiters = new Set<() => void>();
  let welcome: WorkerWelcome | undefined;
  let stopping = false;
  /** The claim whose answer hasn't arrived: retried with the same id. */
  let pending: string | undefined;

  const reviewJobs = new Map<string, Promise<void>>();
  const reviewStop = new AbortController();
  let reviewRequest: { id: string; firstSend: Instant } | undefined;
  const free = () => Math.max(0, capacity - attempts.size - reviewJobs.size);
  const wakeSlots = () => {
    for (const wake of [...slotWaiters]) wake();
  };

  /** The coordinator this worker follows: bound from its first welcome (ADR-0014 "Joining"). */
  let coordinator: string | undefined;

  /** Hands a lease back at shutdown; a refusal other than an ended lease is reported. */
  async function handBack(fence: Fence) {
    const r = await service.release(worker, fence, "shutdown");
    if (!r.ok && r.error.code !== "stale_fence")
      onError(
        new Error(
          `${worker}: the lease wasn't handed back (${r.error.code}: ${r.error.message}); it runs out on its own.`,
        ),
      );
  }

  async function hello(): Promise<Result<WorkerWelcome, WorkerRefusal>> {
    const r = await service.hello(worker, options.hello);
    if (r.ok && coordinator !== undefined && r.value.coordinator !== coordinator) {
      welcome = undefined;
      return {
        ok: false,
        error: {
          code: "not_allowed",
          message: `This worker follows ${coordinator}; ${r.value.coordinator} answered at its address.`,
        },
      };
    }
    if (r.ok) coordinator = r.value.coordinator;
    welcome = r.ok ? r.value : undefined;
    return r;
  }

  function lose(attempt: Attempt) {
    attempt.lost = true;
    attempt.controller.abort();
  }

  function arm(attempt: Attempt) {
    const deadline = attempt.deadline;
    if (!deadline) return;
    if (attempt.timer !== undefined) timers.clear(attempt.timer);
    attempt.timer = timers.set(
      () => {
        attempt.timer = undefined;
        if (deadline.passed(at())) lose(attempt);
        else arm(attempt);
      },
      Math.max(0, deadline.left(at())) + 1,
    );
  }

  async function renew(
    attempt: Attempt,
    receive: ReturnType<typeof createWorkerSession>["receive"],
    previewRenewed?: () => void,
  ): Promise<boolean> {
    if (attempt.lost) return false;
    const deadline = attempt.deadline;
    if (deadline?.passed(at())) {
      lose(attempt);
      return false;
    }
    const n = deadline?.sent(at());
    const previewSent = performance.now();
    const r = await service.renew(worker, attempt.assignment.lease.fence).finally(() => {
      attempt.renewals++;
    });
    if (r.ok) {
      if (!attempt.deadline) {
        attempt.previewExpires = previewSent + r.value.ttlMs;
        attempt.armPreview?.();
      }
      if (deadline && n !== undefined && deadline.renewed(n, at(), r.value.ttlMs)) arm(attempt);
      if (!attempt.lost) {
        previewRenewed?.();
        receive(r.value.guidance ?? []);
      }
      return !attempt.lost;
    }
    if (r.error.code === "stale_fence" || r.error.code === "not_allowed") {
      lose(attempt);
      return false;
    }
    // The coordinator is unreachable or busy: keep working until the deadline.
    if (deadline?.passed(at())) {
      lose(attempt);
      return false;
    }
    return true;
  }

  async function upload(entry: OutboxEntry): Promise<boolean> {
    const blobs = options.leaseBlobs;
    if (!blobs) return true;
    const remote = blobs.remote(entry.fence);
    for (const named of outcomeBlobs(entry.report.outcome)) {
      const blob = await blobs.local.get(named.hash);
      // Missing here: the coordinator refuses the report (`blob_missing`), and says which.
      if (!blob) continue;
      try {
        await remote.put(blob.content, blob.mediaType);
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Sends one report, kept in the outbox while unanswered. The first send uploads the outcome's
   * blobs, then reports. A replay (`again`) reports first: a report that landed is answered from
   * its receipt, and a lease that ended refuses uploads, so uploading first would never reach the
   * receipt (M1). Only `blob_missing` uploads them and reports once more.
   */
  function deliver(entry: OutboxEntry, again = false): Promise<void> {
    const inFlight = sending.get(entry.leaseId);
    if (inFlight) return inFlight;
    const send = async () => {
      try {
        return await service.report(worker, entry.fence, entry.report);
      } catch (error) {
        // A throw is a bug, not an outage: it isn't sent again.
        await outbox.delete(entry.leaseId);
        throw error;
      }
    };
    const run = (async () => {
      let r: Awaited<ReturnType<WorkerService["report"]>> | undefined;
      if (again) {
        r = await send();
        // The uploads didn't all land before: upload them now (a refused one leaves the report
        // waiting), then report again.
        if (!r.ok && r.error.code === "blob_missing" && options.leaseBlobs) r = undefined;
      }
      if (r === undefined) {
        if (!(await upload(entry))) return;
        r = await send();
      }
      if (r.ok) {
        await outbox.delete(entry.leaseId);
        return;
      }
      if (r.error.code === "unavailable" || r.error.code === "not_coordinator") return;
      await outbox.delete(entry.leaseId);
      if (!entry.lost) {
        const code = r.error.code === "stale_fence" ? "stale-fence" : r.error.code;
        onError(
          new Error(`outcome for ${entry.leaseId} not recorded: ${code}: ${r.error.message}`),
        );
      }
    })().finally(() => sending.delete(entry.leaseId));
    sending.set(entry.leaseId, run);
    return run;
  }

  /** Sends again every report still waiting for its answer. */
  async function flush() {
    for (const entry of await outbox.list())
      if (!sending.has(entry.leaseId)) await deliver(entry, true).catch(onError);
  }

  async function execute(attempt: Attempt) {
    arm(attempt);
    const { request, lease } = attempt.assignment;
    const alive = () =>
      !attempt.controller.signal.aborted &&
      (attempt.deadline
        ? !attempt.deadline.passed(at())
        : performance.now() < attempt.previewExpires);
    const preview =
      options.previews && service.previewOpened
        ? attemptPreview({
            publish: options.previews,
            renewal: () => attempt.renewals,
            service,
            worker,
            lease,
            signal: attempt.controller.signal,
            alive,
            onError,
          })
        : undefined;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    if (preview && !attempt.deadline) {
      attempt.armPreview = () => {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(
          () => {
            if (alive()) attempt.armPreview?.();
            else void preview.close().catch(onError);
          },
          Math.max(1, Math.ceil(attempt.previewExpires - performance.now())),
        );
        previewTimer.unref();
      };
      attempt.armPreview();
    }
    const sendEvents = service.sessionEvents?.bind(service);
    const sendGuidance = service.guidanceDelivered?.bind(service);
    const session = createWorkerSession({
      ...(sendEvents
        ? {
            sendEvents: (events) => sendEvents(worker, lease.fence, events),
          }
        : {}),
      ...(sendGuidance
        ? {
            async sendGuidance(batch) {
              const result = await sendGuidance(worker, lease.fence, batch);
              return result.ok || result.error.code === "stale_fence";
            },
          }
        : {}),
      timers,
    });
    const live = {
      onGuidance: session.onGuidance,
      delivered: session.delivered,
      ...(preview
        ? {
            preview: preview.preview,
            previewFailed: preview.previewFailed,
            closePreview: preview.close,
          }
        : {}),
    };
    const controlStop = new AbortController();
    const controlSignal = AbortSignal.any([controlStop.signal, attempt.controller.signal]);
    const controls = options.controlAttempt?.(attempt.assignment, controlSignal).catch((error) => {
      if (!controlSignal.aborted) {
        onError(error);
        attempt.controller.abort();
      }
    });
    let outcome: AgentStageOutcome;
    try {
      outcome = await options.executor.run(request, {
        signal: attempt.controller.signal,
        heartbeatMs: lease.heartbeatMs,
        async heartbeat() {
          return renew(attempt, session.receive, preview?.renewed);
        },
        ...(service.sessionEvents ? { onEvent: session.onEvent } : {}),
        lease: { leaseId: lease.leaseId, fence: lease.fence },
        session: live,
      });
    } catch (error) {
      outcome = {
        kind: "failed",
        error: { code: "executor_threw", message: errorText(error) },
        retryable: false,
        usage: { costUsd: 0 },
      };
    }
    controlStop.abort();
    await controls;
    clearTimeout(previewTimer);
    delete attempt.armPreview;
    await preview?.close().catch(onError);
    await session.finish();
    if (attempt.timer !== undefined) timers.clear(attempt.timer);
    attempt.timer = undefined;
    if (stopping && attempt.controller.signal.aborted && !attempt.lost) {
      // Shutdown, not an outcome: hand the attempt back so the next start runs it again.
      await handBack(lease.fence);
      return;
    }
    // Whatever it has, it reports; a lease lost meanwhile makes the report a refused one.
    const entry: OutboxEntry = {
      leaseId: lease.leaseId,
      fence: lease.fence,
      report: plain({ outcome }),
      lost: attempt.lost,
    };
    await outbox.put(entry);
    await deliver(entry);
  }

  function releaseUnrun(fence: Fence) {
    const released = handBack(fence)
      .catch(onError)
      .finally(() => releases.delete(released));
    releases.add(released);
  }

  function start(assignment: AttemptAssignment, sent: Instant) {
    const lease = assignment.lease;
    const deadline = clocks ? leaseDeadline(lease, sent, sent, options.marginMs) : undefined;
    if (stopping || deadline?.passed(at())) {
      // The reply came after its own deadline, or once this worker was stopping (a claim still
      // in flight at shutdown): hand it back unrun.
      releaseUnrun(lease.fence);
      return false;
    }
    const attempt: Attempt = {
      assignment,
      controller: new AbortController(),
      lost: false,
      ...(deadline ? { deadline } : {}),
      done: Promise.resolve(),
      renewals: 0,
      previewExpires: performance.now() + Math.min(lease.remainingMs, lease.ttlMs),
    };
    attempts.set(lease.leaseId, attempt);
    attempt.done = execute(attempt)
      .catch(onError)
      .finally(() => {
        if (attempt.timer !== undefined) timers.clear(attempt.timer);
        attempts.delete(lease.leaseId);
        wakeSlots();
      });
    return true;
  }

  /** One claim. `started` an attempt, `none` was ready, or `refused` (back off). */
  async function claimOnce(
    waitMs: number,
    signal: AbortSignal,
  ): Promise<"started" | "none" | "refused"> {
    if (options.runReview && service.reviewClaim && !pending) {
      const answerSend = at();
      reviewRequest ??= { id: newId(), firstSend: answerSend };
      const review = await service.reviewClaim(
        worker,
        {
          claimId: reviewRequest.id,
          free: free(),
          waitMs: 0,
          ...(welcome && { pools: welcome.pools }),
        },
        signal,
      );
      if (!review.ok && review.error.code === "unavailable") return "refused";
      const { firstSend } = reviewRequest;
      reviewRequest = undefined;
      if (review.ok && review.value) {
        const assignment = review.value;
        const id = assignment.lease.leaseId;
        if (stopping || signal.aborted) {
          releaseUnrun(assignment.lease.fence);
          return "none";
        }
        if (!reviewJobs.has(id)) {
          const job = options
            .runReview(assignment, firstSend, answerSend, reviewStop.signal)
            .catch(onError)
            .finally(() => {
              reviewJobs.delete(id);
              wakeSlots();
            });
          reviewJobs.set(id, job);
        }
        return "started";
      }
    }
    pending ??= newId();
    const claim = {
      claimId: pending,
      free: free(),
      waitMs,
      ...(welcome ? { pools: welcome.pools } : {}),
    };
    let sent = at();
    let r = await service.claim(worker, claim, signal);
    if (clocks && !stopping && r.ok && r.value) {
      const lease = r.value.lease;
      const arrived = at();
      const margin = options.marginMs ?? leaseMargin(lease.ttlMs);
      if (Math.max(arrived.wall - sent.wall, arrived.mono - sent.mono) > margin) {
        // A long poll or preparation can use up the send-based deadline. Replay the same claim
        // to confirm its remaining time against a recent send, without assuming any delivery
        // time or comparing the coordinator's clock to ours.
        sent = arrived;
        r = await service.claim(worker, { ...claim, waitMs: 0 }, signal);
        if (!r.ok && r.error.code === "unavailable") return "refused";
        if (!r.ok || r.value === null) releaseUnrun(lease.fence);
      }
    }
    // No answer reached us (the transport says `unavailable`): retry with the same id, so a lost
    // assignment comes back with the time left.
    if (!r.ok && r.error.code === "unavailable") return "refused";
    pending = undefined;
    if (!r.ok) {
      if (r.error.code === "not_allowed") welcome = undefined;
      return r.error.code === "stale_fence" ? "none" : "refused";
    }
    if (r.value === null) return "none";
    return start(r.value, sent) ? "started" : "none";
  }

  /** The executor's git proxy: the lease's own session, through the coordinator. */
  const gitProxy: GitProxy = {
    async open(request) {
      const attempt = [...attempts.values()].find(
        (a) =>
          a.assignment.request.runId === request.runId &&
          same(a.assignment.request.stage, request.stage),
      );
      const session = attempt?.assignment.access.git;
      if (session)
        return {
          ok: true,
          value: {
            id: session.id,
            remoteUrl: options.gitRemote
              ? options.gitRemote(session.remoteUrl, attempt.assignment.lease.leaseId)
              : session.remoteUrl,
            expiresAt: session.expiresAt,
          },
        };
      if (options.gitProxy) return options.gitProxy.open(request);
      return {
        ok: false,
        error: {
          code: "no_git_session",
          message: "The coordinator granted this attempt no git session.",
        },
      };
    },
    async pushes(sessionId) {
      const attempt = bySession(sessionId);
      if (attempt) {
        const r = await service.pushes(worker, attempt.assignment.lease.fence);
        return r.ok
          ? { ok: true, value: r.value.pushes }
          : { ok: false, error: { code: r.error.code, message: r.error.message } };
      }
      if (options.gitProxy) return options.gitProxy.pushes(sessionId);
      return {
        ok: false,
        error: { code: "unknown_session", message: "No lease holds that session." },
      };
    },
    async close(sessionId) {
      // The coordinator closes a lease's session when it records the report or ends the lease.
      if (bySession(sessionId)) return;
      await options.gitProxy?.close(sessionId);
    },
  };

  function bySession(sessionId: string) {
    return [...attempts.values()].find((a) => a.assignment.access.git?.id === sessionId);
  }

  /**
   * The executor's blob store behind the relay: local first, then the coordinator, under a
   * running lease whose request names the blob. Writes stay local until the report uploads them.
   */
  function blobs(): BlobStore | undefined {
    const lease = options.leaseBlobs;
    if (!lease) return undefined;
    return {
      put: (content, mediaType) => lease.local.put(content, mediaType),
      async get(hash) {
        const held = await lease.local.get(hash);
        if (held) return held;
        const attempt = [...attempts.values()].find((a) =>
          requestBlobs(a.assignment.request).has(hash),
        );
        if (!attempt) return null;
        const fetched = await lease.remote(attempt.assignment.lease.fence).get(hash);
        if (fetched) await lease.local.put(fetched.content, fetched.mediaType);
        return fetched;
      },
    };
  }

  function inFlight(): Promise<unknown>[] {
    return [...[...attempts.values()].map((a) => a.done), ...sending.values(), ...releases];
  }

  async function stop() {
    stopping = true;
    reviewStop.abort();
    for (const a of attempts.values()) a.controller.abort();
    await Promise.allSettled([...inFlight(), ...reviewJobs.values()]);
  }

  return {
    hello,
    /**
     * One round without waiting (the one-process path): reports still waiting are sent, then
     * attempts are claimed while slots are free. Returns whether it started any.
     */
    async poll(): Promise<boolean> {
      if (stopping) return false;
      if (!welcome) {
        const r = await hello();
        if (!r.ok) {
          // Not the coordinator (a replica, a copied store), or not yet: nothing to do here.
          if (r.error.code !== "not_coordinator" && r.error.code !== "unavailable")
            onError(new Error(`${worker}: hello refused: ${r.error.code}: ${r.error.message}`));
          return false;
        }
      }
      await flush();
      let did = false;
      while (!stopping && free() > 0) {
        const r = await claimOnce(0, new AbortController().signal);
        if (r !== "started") break;
        did = true;
      }
      return did;
    },
    /** `factory worker`'s loop: hello, then long-polled claims, until `signal` aborts. */
    async run(signal: AbortSignal) {
      const first = options.retryMs ?? 1000;
      let backoff = first;
      const pause = (ms: number) =>
        new Promise<void>((resolve) => {
          const done = () => {
            timers.clear(timer);
            slotWaiters.delete(done);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = timers.set(done, ms);
          slotWaiters.add(done);
          signal.addEventListener("abort", done, { once: true });
        });
      while (!signal.aborted) {
        if (!welcome) {
          const r = await hello().catch((e: unknown) => {
            onError(e);
            return undefined;
          });
          if (!r?.ok) {
            await pause(backoff);
            backoff = Math.min(backoff * 2, RETRY_CAP_MS);
            continue;
          }
          backoff = first;
        }
        await flush();
        if (free() === 0) {
          await pause(1000);
          continue;
        }
        const r = await claimOnce(options.claimWaitMs ?? 25_000, signal).catch((e: unknown) => {
          onError(e);
          return "refused" as const;
        });
        if (r === "refused") {
          await pause(backoff);
          backoff = Math.min(backoff * 2, RETRY_CAP_MS);
        } else backoff = first;
      }
      await stop();
    },
    /** Stops every attempt and hands its lease back (shutdown). */
    stop,
    /**
     * Stops one attempt that is no longer its run's (a cancel); it reports what it has. Its lease
     * is no longer the run's, so a refusal of that report is expected, as after a refused renewal:
     * a canceled branch's report is refused, since its branch holds no lease (P2-R3d H3).
     */
    abort(leaseId: string) {
      const attempt = attempts.get(leaseId);
      if (attempt) lose(attempt);
    },
    abortRun(runId: string) {
      for (const attempt of attempts.values())
        if (attempt.assignment.request.runId === runId) lose(attempt);
    },
    /** The attempts running here. */
    running(): { leaseId: string; runId: string; stage: StageInstance; aborted: boolean }[] {
      return [...attempts.values()].map((a) => ({
        leaseId: a.assignment.lease.leaseId,
        runId: a.assignment.request.runId,
        stage: a.assignment.request.stage,
        aborted: a.controller.signal.aborted,
      }));
    },
    /** Attempts running, reports being sent and late releases, for drains. */
    inFlight,
    count: () => attempts.size + sending.size + releases.size,
    welcome: () => welcome,
    gitProxy,
    blobs,
  };
}

export type WorkerRunner = ReturnType<typeof createWorkerRunner>;
