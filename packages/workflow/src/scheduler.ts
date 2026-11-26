/**
 * The one-process scheduler: it hands each kind of work to its interface and reports the result
 * back as a command. Each round (`tick`):
 *
 * 1. fires due timers (approval reminders and expiry, wait deadlines, effect retries);
 * 2. dispatches outbox effects to their `Effector` (`effect_started` first, under the effector's
 *    actor and approval, once per delivery attempt, so the timeline shows every one; the result is
 *    decided in the transaction that finishes the outbox row). A `lookup` effector's redelivery
 *    waits on core's monotonic clock (ADR-0018); a store this engine may not write (a replica, a
 *    clock ahead) leaves the round without dispatching, rather than spinning;
 * 3. walks the active runs: an agent attempt with no worker gets a lease (core's worker lease on
 *    the run stream) and runs through the `AgentStageExecutor` with heartbeats; an attempt whose
 *    lease expired (a crashed worker) is claimed again and re-run, with the last exported resume
 *    bundle; a gate pass runs through the `GatePassRunner`; an approval stage is opened with its
 *    resolver inputs; work for an attempt that is no longer current (a cancel) is aborted;
 * 4. after the merge, looks at the forge through the `ForgeObserver` (observe.ts), at most once
 *    per `observeMs` per subject, in the background: a merge in the merge queue until the queue
 *    merges it (out of the queue counts only when seen twice in a row), each `verify_live` gate
 *    until it has a result, and a rollback's revert pull request until it merges or closes. Only
 *    news is recorded. The revert watch runs when its timer fires, through the outbox
 *    (domain.ts), so it works on a run that ended.
 *
 * Agent stages and gate passes run in the background and report when they finish. `run(signal)`
 * loops until the signal aborts, then stops every attempt, hands its lease back (so the next
 * start picks it up at once) and returns.
 */
import type { AgentStage, Principal, StageInstance } from "@agentrail/contracts";
import type { Delivered, Fence, Json } from "@agentrail/core";
import type { ChangeStats } from "./cel.ts";
import type {
  AgentStageExecutor,
  AgentStageOutcome,
  AgentStageRequest,
  Effector,
  EffectRequest,
  EffectResult,
  GatePassRunner,
  GitChange,
  ProducedArtifact,
  Result,
} from "./contract.ts";
import {
  limitsOf,
  type OutcomeBody,
  pullNumberOf,
  resolveAgent,
  reviewOutput,
  runBudget,
} from "./decide.ts";
import { type EffectJob, effectActor, isObserveJob, type ObserveJob, SYSTEM } from "./domain.ts";
import { gitChangeOf, runStream, type WorkflowEngine } from "./engine.ts";
import type { ForgeObserver } from "./observe.ts";
import {
  type Current,
  currentChange,
  isIssueStatus,
  isReviewResponse,
  type PassRecord,
  REVIEW_RESPONSE_BYTES,
  type RunView,
  revertKeyOf,
  stageKey,
  TERMINAL,
  windowTimerOf,
} from "./state.ts";

export type RepoInfo = { cloneUrl: string; baseRef: string; baseSha: string };

export type SchedulerOptions = {
  engine: WorkflowEngine;
  executor: AgentStageExecutor;
  gates: GatePassRunner;
  effectors: readonly Effector[];
  /** The repository an agent stage clones, and its base. */
  resolveRepo(slug: string, signal: AbortSignal): Promise<Result<RepoInfo>>;
  /** What approval resolvers look up (CODEOWNERS, teams). Changed paths are filled in here. */
  resolverInputs?(
    run: RunView,
    stage: StageInstance,
  ): Promise<{ codeowners?: string; teams?: Record<string, Principal[]> }>;
  /**
   * Reads the forge after the merge: the merge queue, `verify_live`'s checks, the revert pull
   * request and the revert watch. Without one, a live gate records an `error` at once, a queued
   * merge waits until its deadline, and the revert watch finds nothing.
   */
  observer?: ForgeObserver;
  /** How often one subject (a queued merge, a live gate, a revert PR) is looked at. Default 30 s. */
  observeMs?: number;
  /** This scheduler's worker id, the lease holder. Unique per process. */
  workerId: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  /** Agent stages run at once. */
  maxConcurrent?: number;
  /** How long a claimed effect is hidden from other dispatches. */
  effectVisibilityMs?: number;
  /** How often `run` polls when nothing wakes it. */
  pollMs?: number;
  onError?(error: unknown): void;
};

type Running = {
  controller: AbortController;
  runId: string;
  stage: StageInstance;
  done: Promise<void>;
  pool: string;
};

const AGENT_IO_TIMEOUT_MS = 120_000;

class AgentIOTimeout extends Error {
  readonly code: string;

  constructor(code: string, step: string) {
    super(`Timed out during ${step}`);
    this.code = code;
  }
}

/** Repository and artifact I/O around the executor also occupies the leased slot. */
async function agentIO<T>(
  code: string,
  step: string,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const combined = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(
    () => timeout.abort(new AgentIOTimeout(code, step)),
    AGENT_IO_TIMEOUT_MS,
  );
  let aborted: (() => void) | undefined;
  try {
    const stopped = new Promise<never>((_, reject) => {
      aborted = () => reject(combined.reason);
      combined.addEventListener("abort", aborted, { once: true });
    });
    return await Promise.race([stopped, work(combined)]);
  } finally {
    clearTimeout(timer);
    if (aborted) combined.removeEventListener("abort", aborted);
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * ADR-0018: an effector that requires approval must be `idempotent`. A `lookup` effect can still
 * duplicate when the forge commits the first call after a redelivery's lookup, so one declared
 * `lookup` (or `at_least_once`) may never carry an approval, and the scheduler refuses to start.
 * An undeclared one is accepted, as in Phase 1, so a composition root that passes effectors
 * without their declarations keeps working; the domain still treats it as `lookup` for its waits.
 */
export function checkEffectors(effectors: readonly Effector[]): void {
  for (const e of effectors)
    if (e.requiresApproval && e.guarantee !== undefined && e.guarantee !== "idempotent")
      throw new Error(
        `${e.name} requires approval, so it must be idempotent, not ${e.guarantee} (ADR-0018)`,
      );
}

export function createScheduler(options: SchedulerOptions) {
  checkEffectors(options.effectors);
  const { engine } = options;
  const core = engine.core;
  const ttl = options.leaseTtlMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.floor(ttl / 3));
  const maxConcurrent = options.maxConcurrent ?? 2;
  const agents = new Map<string, Running>();
  const passes = new Map<
    string,
    { controller: AbortController; done: Promise<void>; runId: string }
  >();
  const opening = new Set<string>();
  const rerun = new Map<string, string[]>();
  const observeMs = options.observeMs ?? 30_000;
  /** Looks at the forge in flight, by subject, and when each subject was last looked at. */
  const observing = new Map<string, Promise<void>>();
  const looked = new Map<string, number>();
  /** Consecutive looks that found a queued merge out of its queue, by merge effect key. */
  const outOfQueue = new Map<string, number>();
  const observeStop = new AbortController();
  let stopping = false;
  let wake: (() => void) | undefined;
  const report = (e: unknown) => options.onError?.(e);

  function kick() {
    wake?.();
  }

  // ── Effects ────────────────────────────────────────────────────────────────────────────────

  async function deliver(effect: Delivered): Promise<Json> {
    if (isObserveJob(effect.request)) return searchForRevert(effect.request);
    const job = effect.request as EffectJob;
    const v = await engine.prepare(job.runId);
    const fx = v?.effects[job.idempotencyKey];
    if (!v || !fx) return { skipped: true };
    const effector = options.effectors.find((e) => e.name === fx.effect);
    if (!effector)
      return {
        ok: false,
        error: { code: "unknown_effector", message: `${fx.effect} isn't installed` },
        retryable: false,
      };
    const actor = effectActor(fx);
    // One start per delivery attempt (ADR-0018): a redelivery is recorded too, under its own key.
    await engine.handle({
      key: `effect-start:${effect.key}:${effect.attempt.n}`,
      stream: runStream(job.runId),
      actor,
      body: { type: "effect_started", key: job.idempotencyKey },
    });
    const after = await engine.view(job.runId);
    const started = after?.effects[job.idempotencyKey];
    if (!after || started?.status !== "started") return { skipped: true };
    // A run that ended (a cancel accepted) makes no new write, even for an effect started before;
    // only its revert runs after the end.
    if (
      TERMINAL.has(after.status) &&
      started.stage.id !== "revert" &&
      !isIssueStatus(started, after.runId)
    )
      return { skipped: true };
    const approval = fx.approvalId === undefined ? undefined : after.approvals[fx.approvalId];
    const change = fx.artifactHash === undefined ? undefined : gitChangeOf(after, fx.artifactHash);
    const request: EffectRequest = {
      runId: job.runId,
      stage: fx.stage,
      idempotencyKey: job.idempotencyKey,
      effect: fx.effect,
      ...(approval
        ? { approval: { approvalId: approval.approvalId, bindsTo: approval.bindsTo } }
        : {}),
      ...(change ? { change } : {}),
      workItem: after.workItem,
      params: fx.params ?? {},
    };
    let result: EffectResult;
    try {
      if (isReviewResponse(fx, v.runId)) {
        const hash = fx.params?.responseHash;
        const blob = typeof hash === "string" ? await engine.options.blobs.get(hash) : undefined;
        if (!blob?.content.byteLength || blob.content.byteLength > REVIEW_RESPONSE_BYTES)
          throw Error("The review response is missing or exceeds the size limit.");
        const body = new TextDecoder("utf-8", { fatal: true }).decode(blob.content);
        request.params = { number: fx.params?.number, body };
      }
      result = await effector.apply(request, new AbortController().signal);
    } catch (error) {
      result = {
        ok: false,
        error: { code: "effector_threw", message: errorText(error) },
        retryable: false,
      };
    }
    return JSON.parse(JSON.stringify(result)) as Json;
  }

  // ── After the merge ────────────────────────────────────────────────────────────────────────

  /** The revert watch's search, when its window closed (the outbox delivers it). */
  async function searchForRevert(job: ObserveJob): Promise<Json> {
    const v = await engine.prepare(job.runId);
    const merged = v?.merged;
    if (!v || !merged || !v.revertWatch) return { ok: true, found: null };
    if (!options.observer)
      return {
        ok: false,
        error: { code: "no_observer", message: "no forge observer is configured" },
        retryable: false,
      };
    const change = gitChangeOf(v, merged.changeHash) ?? gitChangeOf(v);
    const repo = change?.git.repo ?? v.workItem.repo;
    if (!repo)
      return {
        ok: false,
        error: { code: "no_repo", message: "the run names no repository" },
        retryable: false,
      };
    const number = merged.number ?? pullNumberOf(v);
    const found = await options.observer
      .findRevert(
        {
          repo,
          baseRef: change?.git.baseRef ?? "main",
          mergeSha: merged.sha,
          headSha: merged.headSha,
          ...(number === undefined ? {} : { pullRequest: number }),
          since: Date.parse(merged.at),
          until: Date.parse(v.revertWatch.until),
        },
        observeStop.signal,
      )
      .catch((error: unknown) => ({
        ok: false as const,
        error: { code: "observer_threw", message: errorText(error) },
      }));
    if (!found.ok) return { ok: false, error: found.error, retryable: true } as unknown as Json;
    return JSON.parse(JSON.stringify({ ok: true, found: found.value })) as Json;
  }

  /** Starts a look at the forge for `subject` unless one is in flight or it was looked at lately. */
  function look(subject: string, work: () => Promise<void>): boolean {
    if (observing.has(subject)) return false;
    const last = looked.get(subject);
    if (last !== undefined && engine.clock() - last < observeMs) return false;
    looked.set(subject, engine.clock());
    const done = work()
      .catch(report)
      .finally(() => {
        observing.delete(subject);
        kick();
      });
    observing.set(subject, done);
    return true;
  }

  function observeRun(v: RunView): boolean {
    const cur = v.current;
    const observer = options.observer;
    const stream = runStream(v.runId);
    const signal = observeStop.signal;
    if (cur.kind === "effect" && cur.queued && cur.key) {
      const key = cur.key;
      const fx = v.effects[key];
      const change = gitChangeOf(v, fx?.artifactHash);
      const number = cur.queued.number ?? pullNumberOf(v);
      if (!observer || !change || number === undefined) return false;
      return look(`merge:${key}`, async () => {
        const r = await observer.pullRequest(
          { repo: change.git.repo, number, headSha: change.git.headSha },
          signal,
        );
        if (!r.ok) return;
        const pull = r.value;
        if (pull.state === "open") {
          if (pull.queued !== false) {
            outOfQueue.delete(key);
            return;
          }
          // Out of the queue on two looks in a row, so a merge in progress isn't taken for a drop.
          const seen = (outOfQueue.get(key) ?? 0) + 1;
          outOfQueue.set(key, seen);
          if (seen < 2) return;
        }
        outOfQueue.delete(key);
        await engine.handle({
          key: `observed:${key}:${pull.state}`,
          stream,
          actor: SYSTEM.scheduler,
          body: { type: "observed", subject: "merge", key, pull } as unknown as Json,
        });
      });
    }
    if (cur.kind === "live") {
      const pass = v.passes[cur.passId];
      const config = engine.config(v.configDigest);
      const merged = v.merged;
      const change = gitChangeOf(v, merged?.changeHash) ?? gitChangeOf(v);
      const window = v.timers[windowTimerOf(cur.passId)];
      if (!pass) return false;
      let did = false;
      for (const gate of pass.gates ?? []) {
        if (pass.results[gate] !== undefined) continue;
        const spec = config?.gates[gate];
        const record = (result: "pass" | "fail" | "error", summary: string) =>
          engine.handle({
            key: `live:${cur.passId}:${gate}`,
            stream,
            actor: SYSTEM.verifier,
            body: { type: "live_result", passId: cur.passId, gate, result, summary },
          });
        did =
          look(`live:${cur.passId}:${gate}`, async () => {
            if (!observer || !spec || !merged || !change) {
              await record(
                "error",
                !observer
                  ? "No forge observer is configured, so the checks after the merge can't be read."
                  : `${gate} can't be checked: the run has no merged change or gate definition.`,
              );
              return;
            }
            const r = await observer.liveCheck(
              {
                runId: v.runId,
                stage: pass.stage,
                gate,
                spec,
                repo: change.git.repo,
                baseRef: change.git.baseRef,
                sha: merged.sha,
                since: Date.parse(merged.at),
                until: window ? Date.parse(window.fireAt) : engine.clock(),
              },
              signal,
            );
            if (!r.ok || r.value.result === "pending") return;
            await record(r.value.result, r.value.summary);
          }) || did;
      }
      return did;
    }
    if (cur.kind === "rollback") {
      const key = revertKeyOf(v.runId);
      const fx = v.effects[key];
      const number = fx?.status === "succeeded" ? fx.result?.number : undefined;
      const repo = gitChangeOf(v)?.git.repo ?? v.workItem.repo;
      if (!observer || typeof number !== "number" || !repo) return false;
      return look(`revert:${v.runId}`, async () => {
        const r = await observer.pullRequest({ repo, number }, signal);
        if (!r.ok || r.value.state === "open") return;
        await engine.handle({
          key: `observed:${key}:${r.value.state}`,
          stream,
          actor: SYSTEM.scheduler,
          body: { type: "observed", subject: "revert", key, pull: r.value } as unknown as Json,
        });
      });
    }
    return false;
  }

  // ── Agent stages ───────────────────────────────────────────────────────────────────────────

  async function text(hash: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    if (hash === undefined) return undefined;
    const blob = await agentIO("blob_store_timeout", "read attempt inputs", signal, () =>
      engine.options.blobs.get(hash),
    );
    return blob ? new TextDecoder().decode(blob.content) : undefined;
  }

  async function buildRequest(
    v: RunView,
    cur: Extract<Current, { kind: "agent" }>,
    signal: AbortSignal,
  ): Promise<Result<AgentStageRequest>> {
    const config = engine.config(v.configDigest);
    const stage = config?.definition.spec.stages.find((s) => s.id === cur.stage.id);
    if (!config || stage?.kind !== "agent")
      return {
        ok: false,
        error: { code: "config_missing", message: "the run's configuration isn't loaded" },
      };
    const r = resolveAgent(v, config, engine.deps, stage as AgentStage);
    const agent = config.agents[r.agentName];
    const runner = config.runners[r.runner];
    const poolName = cur.pool ?? r.pool;
    const pool = config.pools[poolName];
    if (!agent || !runner || !pool)
      return {
        ok: false,
        error: {
          code: "config_missing",
          message: `agent ${r.agentName}, runner ${r.runner} or pool ${poolName} is missing`,
        },
      };
    if (!v.workItem.repo)
      return {
        ok: false,
        error: { code: "no_repo", message: "the work item names no repository" },
      };
    const slug = v.workItem.repo;
    const repo = await agentIO("repo_timeout", "resolve repository", signal, (bounded) =>
      options.resolveRepo(slug, bounded),
    );
    if (!repo.ok) return repo;
    const decls = config.definition.spec.artifacts ?? {};
    const inputs: ProducedArtifact[] = [];
    for (const ref of stage.inputs ?? []) {
      const a = v.artifacts[ref.split(".").pop() as string];
      if (!a) continue;
      const change = a.type === "git/change" ? gitChangeOf(v, a.hash) : undefined;
      inputs.push(
        change ?? {
          name: a.name,
          type: a.type,
          hash: a.hash,
          ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
          sizeBytes: a.sizeBytes,
        },
      );
    }
    const outputs = stage.outputs.map((name) => ({
      name,
      type: decls[name]?.type ?? "unknown/unknown",
    }));
    const response = reviewOutput(v, stage, config);
    if (response && !stage.outputs.includes(response.name)) outputs.push(response);
    const pushRef =
      outputs.some((o) => o.type === "git/change") && r.permissions === "workspace_write"
        ? `refs/heads/factory/${v.runId}/${stage.id}`
        : undefined;
    let feedback: AgentStageRequest["feedback"];
    const previous = cur.feedback ?? v.reviewFeedback?.[stage.id];
    if (previous) {
      const body = previous.text ?? (await text(previous.hash, signal));
      feedback = {
        cause: previous.cause,
        text: body ?? `The previous attempt was sent back (${previous.cause}).`,
        ...(previous.hash === undefined ? {} : { hash: previous.hash }),
      };
    }
    let resume: AgentStageRequest["resume"];
    const bundle = await text(cur.resume, signal);
    if (bundle !== undefined) {
      try {
        resume = JSON.parse(bundle);
      } catch {
        resume = undefined;
      }
    }
    const limits = v.limits ?? limitsOf(config);
    const status = runBudget(v, limits, engine.deps.budget, engine.clock());
    const remaining = engine.deps.budget.remaining(limits, status);
    const own = stage.limits ?? agent.meta.limits;
    const cap = (a: number | undefined, b: number | undefined) =>
      a === undefined ? b : b === undefined ? a : Math.min(a, b);
    const ownMinutes =
      own?.max_minutes ?? (own?.max_hours === undefined ? undefined : own.max_hours * 60);
    const maxCostUsd = cap(remaining.maxCostUsd, own?.max_cost_usd);
    const maxMinutes = cap(remaining.maxMinutes, ownMinutes);
    const profileSpec = r.profile === undefined ? undefined : config.profiles[r.profile];
    return {
      ok: true,
      value: {
        runId: v.runId,
        stage: cur.stage,
        agent,
        harness: r.harness,
        ...(r.model === undefined ? {} : { model: r.model }),
        permissions: r.permissions,
        ...(r.profile !== undefined && profileSpec
          ? { profile: { name: r.profile, spec: profileSpec } }
          : {}),
        runner: { name: r.runner, spec: runner },
        pool: { name: poolName, spec: pool },
        workItem: v.workItem,
        repo: { slug: v.workItem.repo, ...repo.value },
        ...(pushRef === undefined ? {} : { pushRef }),
        inputs,
        outputs,
        ...(feedback ? { feedback } : {}),
        ...(cur.answer ? { answer: cur.answer } : {}),
        ...(resume ? { resume } : {}),
        limits: {
          ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
          ...(maxMinutes === undefined ? {} : { maxMinutes }),
          ...(agent.meta.max_turns === undefined ? {} : { maxTurns: agent.meta.max_turns }),
        },
      },
    };
  }

  /** The outcome as the worker command carries it: the resume bundle stored, by hash. */
  async function toBody(
    outcome: AgentStageOutcome,
  ): Promise<{ body: OutcomeBody; change?: ChangeStats }> {
    const blobs = engine.options.blobs;
    const store = async (resume: unknown) =>
      resume === undefined
        ? undefined
        : await blobs.put(JSON.stringify(resume), "application/json");
    switch (outcome.kind) {
      case "submitted": {
        await engine.learn(outcome.artifacts);
        const change = outcome.artifacts.find((a) => a.type === "git/change" && a.git);
        const stats = change
          ? await engine.describe(change as ProducedArtifact & { git: GitChange })
          : undefined;
        const resume = await store(outcome.resume);
        const { resume: _r, ...rest } = outcome;
        return {
          body: { ...rest, ...(resume ? { resume } : {}) },
          ...(stats ? { change: stats } : {}),
        };
      }
      case "question":
      case "budget_exceeded":
      case "failed": {
        const resume = await store(outcome.resume);
        const { resume: _r, ...rest } = outcome;
        return { body: { ...rest, ...(resume ? { resume } : {}) } as OutcomeBody };
      }
      default:
        return { body: outcome };
    }
  }

  async function claim(runId: string) {
    const stream = runStream(runId);
    const claimed = await core.leases.claim(stream, options.workerId, ttl);
    if (!claimed.ok) return undefined;
    const lease = claimed.lease;
    const fence: Fence = {
      stream,
      holder: lease.holder,
      epoch: lease.epoch,
      generation: lease.generation,
    };
    return { lease, fence };
  }

  /** Use the same pinned pool the lease and sandbox request will use, including on recovery. */
  function agentPool(v: RunView, cur: Extract<Current, { kind: "agent" }>) {
    const config = engine.config(v.configDigest);
    const stage = config?.definition.spec.stages.find((s) => s.id === cur.stage.id);
    if (!config || stage?.kind !== "agent") throw Error("Agent stage configuration is missing");
    const name = cur.pool ?? resolveAgent(v, config, engine.deps, stage).pool;
    return { name, limit: config.pools[name]?.max_concurrent_runs };
  }

  function hasSlot(v: RunView, cur: Extract<Current, { kind: "agent" }>) {
    if (agents.size >= maxConcurrent) return false;
    const pool = agentPool(v, cur);
    return (
      pool.limit === undefined ||
      [...agents.values()].filter((a) => a.pool === pool.name).length < pool.limit
    );
  }

  async function startAgent(v: RunView, cur: Extract<Current, { kind: "agent" }>) {
    const claimed = await claim(v.runId);
    if (!claimed) return false;
    return grant(v, cur, claimed);
  }

  /**
   * An attempt leased to a worker this scheduler isn't running. While its lease is live the
   * worker may still be at it (another process); once the lease has expired the claim succeeds,
   * and the run is `stalled` (`lease.expired`) until a worker runs the attempt again: this one at
   * once when it has a free slot, else whichever scheduler first has one.
   */
  async function reclaim(v: RunView, cur: Extract<Current, { kind: "agent" }>) {
    const old = cur.lease;
    if (!old) return false;
    const claimed = await claim(v.runId);
    if (!claimed) return false;
    const stalled = await engine.handle({
      key: `stall:${old.leaseId}`,
      stream: runStream(v.runId),
      actor: SYSTEM.scheduler,
      body: { type: "lease_expired", stage: cur.stage, leaseId: old.leaseId },
    });
    const fresh = await engine.view(v.runId);
    const now = fresh?.current;
    if (
      !stalled.ok ||
      now?.kind !== "agent" ||
      now.phase !== "ready" ||
      stageKey(now.stage) !== stageKey(cur.stage) ||
      !hasSlot(fresh as RunView, now)
    ) {
      await core.leases.release(claimed.fence);
      return stalled.ok;
    }
    return grant(fresh as RunView, now, claimed);
  }

  async function grant(
    v: RunView,
    cur: Extract<Current, { kind: "agent" }>,
    { lease, fence }: NonNullable<Awaited<ReturnType<typeof claim>>>,
  ) {
    const key = `${v.runId}/${stageKey(cur.stage)}`;
    const stream = runStream(v.runId);
    const leaseId = `${v.runId}:${cur.stage.id}:${cur.stage.attempt}:lease${lease.epoch}`;
    const granted = await engine.handle({
      key: `lease:${leaseId}`,
      stream,
      actor: SYSTEM.scheduler,
      body: {
        type: "lease_granted",
        stage: cur.stage,
        leaseId,
        epoch: lease.epoch,
        worker: options.workerId,
        expiresAt: lease.expires,
        // lease.granted requires at least one second.
        heartbeatSeconds: Math.max(1, Math.round(heartbeatMs / 1000)),
      },
    });
    if (!granted.ok || granted.ids.length === 0) {
      await core.leases.release(fence);
      return false;
    }
    const controller = new AbortController();
    const running: Running = {
      controller,
      runId: v.runId,
      pool: agentPool(v, cur).name,
      stage: cur.stage,
      done: Promise.resolve(),
    };
    agents.set(key, running);
    const fresh = (await engine.view(v.runId)) ?? v;
    const current = fresh.current.kind === "agent" ? fresh.current : cur;
    running.done = execute(fresh, current, leaseId, fence, controller)
      .catch(report)
      .finally(() => {
        agents.delete(key);
        kick();
      });
    return true;
  }

  async function execute(
    v: RunView,
    cur: Extract<Current, { kind: "agent" }>,
    leaseId: string,
    fence: Fence,
    controller: AbortController,
  ) {
    const stream = runStream(v.runId);
    let lost = false;
    const renew = async () => {
      if (lost) return false;
      const renewed = await core.leases.renew(fence, ttl);
      if (!renewed.ok) {
        // Another worker owns the attempt now: stop at once, and nothing of this one counts.
        lost = true;
        controller.abort();
      }
      return renewed.ok;
    };
    // Preparing the request (the repository's base, the inputs) can take a while: the lease is
    // renewed meanwhile, and checked once more before the executor starts any work.
    const keepAlive = setInterval(() => void renew().catch(report), heartbeatMs);
    let built: Result<AgentStageRequest>;
    try {
      built = await buildRequest(v, cur, controller.signal);
    } catch (error) {
      // Aborted because the lease was lost: nothing of this attempt is the run's.
      if (lost) return;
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
    if (!(await renew())) return;
    let outcome: AgentStageOutcome;
    if (!built.ok) {
      outcome = { kind: "failed", error: built.error, retryable: true, usage: { costUsd: 0 } };
    } else {
      try {
        outcome = await options.executor.run(built.value, {
          signal: controller.signal,
          heartbeatMs,
          heartbeat: renew,
        });
      } catch (error) {
        outcome = {
          kind: "failed",
          error: { code: "executor_threw", message: errorText(error) },
          retryable: false,
          usage: { costUsd: 0 },
        };
      }
    }
    if (stopping && controller.signal.aborted) {
      // Shutdown, not an outcome: hand the attempt back so the next start runs it again.
      await engine.handle({
        key: `release:${leaseId}`,
        stream,
        actor: SYSTEM.scheduler,
        body: { type: "lease_released", stage: cur.stage, leaseId },
      });
      await core.leases.release(fence);
      return;
    }
    // Another worker owns the attempt now; whatever this one did is not the run's.
    if (lost) return;
    // Describing the change (its statistics) and recording the outcome can outlast a lease too:
    // keep it renewed until the outcome is written, so a finished attempt is never discarded as
    // a stale fence (red-team note, P1-F9).
    const finalizing = setInterval(() => void renew().catch(report), heartbeatMs);
    let reported: Awaited<ReturnType<typeof engine.handle>>;
    try {
      let settlement: Awaited<ReturnType<typeof toBody>>;
      try {
        settlement = await agentIO(
          "outcome_timeout",
          "prepare attempt outcome",
          controller.signal,
          () => toBody(outcome),
        );
      } catch (error) {
        if (controller.signal.aborted) return;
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
      reported = await engine.handle(
        {
          key: `outcome:${leaseId}`,
          stream,
          actor: SYSTEM.scheduler,
          body: {
            type: "agent_outcome",
            stage: cur.stage,
            leaseId,
            outcome: body,
            ...(change ? { change } : {}),
          } as unknown as Json,
        },
        fence,
      );
    } finally {
      clearInterval(finalizing);
      await core.leases.release(fence);
    }
    if (!reported.ok) report(new Error(`outcome for ${leaseId} not recorded: ${reported.error}`));
  }

  // ── Gate passes and approvals ──────────────────────────────────────────────────────────────

  /**
   * A pass whose `gate.pass_completed` is already in the log (the worker stopped between the
   * runner's last record and its report): its settlement comes from that record, never from a
   * second evaluation under the same pass id. A failed pass's detailed feedback went with the
   * worker, so the agent is told which gates failed.
   */
  function settlePass(v: RunView, pass: PassRecord) {
    const outcome = pass.outcome as NonNullable<PassRecord["outcome"]>;
    const done = (async () => {
      let feedback: string | undefined;
      if (outcome === "failed") {
        const failed = Object.entries(pass.results)
          .filter(([, r]) => r.result === "fail" || r.result === "error")
          .map(([gate]) => gate);
        const change = gitChangeOf(v, pass.artifactHash);
        const text = `${failed.length > 0 ? failed.join(", ") : "A gate"} failed on ${change?.git.headSha.slice(0, 12) ?? "the change"}. The verifier's detailed report wasn't kept across a restart of the factory: run the checks to see the failures.`;
        feedback = await engine.options.blobs.put(text, "text/markdown");
      }
      await engine.handle({
        key: `pass-finished:${pass.passId}`,
        stream: runStream(v.runId),
        actor: SYSTEM.verifier,
        body: {
          type: "gate_pass_finished",
          passId: pass.passId,
          outcome,
          ...(feedback ? { feedback: { hash: feedback } } : {}),
        },
      });
      rerun.delete(pass.passId);
    })()
      .catch(report)
      .finally(() => {
        passes.delete(pass.passId);
        kick();
      });
    passes.set(pass.passId, { controller: new AbortController(), done, runId: v.runId });
    return true;
  }

  function startPass(v: RunView, passId: string) {
    const pass = v.passes[passId];
    if (pass?.outcome !== undefined) return settlePass(v, pass);
    const config = engine.config(v.configDigest);
    const change = gitChangeOf(v, pass?.artifactHash);
    if (!pass || !config || !change) return false;
    const stage = config.definition.spec.stages.find((s) => s.id === pass.stage.id);
    const gates =
      stage && (stage.kind === "agent" || stage.kind === "gate") ? (stage.gates ?? []) : [];
    const controller = new AbortController();
    // A person's rerun bypasses the cache: the gates they named, or all of them. The pass's
    // trigger is in the log, so a rerun the scheduler lost (a restart) runs every gate fresh.
    const extra = rerun.get(passId) ?? (pass.trigger === "rerun_gate" ? [] : undefined);
    const done = (async () => {
      const result = await options.gates.run(
        {
          runId: v.runId,
          stage: pass.stage,
          passId,
          change,
          gates,
          workItem: v.workItem,
          ...(extra ? { rerun: extra } : {}),
        },
        controller.signal,
      );
      if (stopping && controller.signal.aborted) return;
      let feedback: string | undefined;
      if (result.ok && result.value.feedback)
        feedback = await engine.options.blobs.put(result.value.feedback.text, "text/markdown");
      await engine.handle({
        key: `pass-finished:${passId}`,
        stream: runStream(v.runId),
        actor: SYSTEM.verifier,
        body: {
          type: "gate_pass_finished",
          passId,
          outcome: result.ok ? result.value.outcome : "error",
          ...(feedback ? { feedback: { hash: feedback } } : {}),
        },
      });
      rerun.delete(passId);
    })()
      .catch(report)
      .finally(() => {
        passes.delete(passId);
        kick();
      });
    passes.set(passId, { controller, done, runId: v.runId });
    return true;
  }

  async function openApproval(v: RunView, stage: StageInstance) {
    const key = `${v.runId}/${stageKey(stage)}`;
    if (opening.has(key)) return false;
    opening.add(key);
    try {
      const extra = (await options.resolverInputs?.(v, stage)) ?? {};
      const change = currentChange(v);
      const stats = change ? engine.deps.contents.stats(change.hash) : undefined;
      await engine.handle({
        key: `open:${v.runId}:${stageKey(stage)}`,
        stream: runStream(v.runId),
        actor: SYSTEM.coordinator,
        body: {
          type: "open_approval",
          stage,
          resolver: { ...extra, ...(stats ? { changedPaths: stats.paths } : {}) },
        } as unknown as Json,
      });
    } finally {
      opening.delete(key);
    }
    return true;
  }

  // ── One round ──────────────────────────────────────────────────────────────────────────────

  // A manual tick and the polling loop can overlap. Share the admission round so both
  // global and pool capacity stay reserved while a lease is being acquired.
  let round: Promise<boolean> | undefined;
  function tick(): Promise<boolean> {
    round ??= runRound().finally(() => {
      round = undefined;
    });
    return round;
  }

  async function runRound(): Promise<boolean> {
    let did = false;
    const active = await engine.active();
    for (const runId of active) await engine.prepare(runId);
    while (await core.fireTimer()) did = true;
    for (;;) {
      const r = await core.dispatch(deliver, options.effectVisibilityMs ?? 300_000);
      if (r.status === "idle") break;
      // Refused (a replica, or a clock ahead of the log): nothing was delivered, so nothing is
      // left for another pass of this round to do.
      if ("refused" in r && r.refused !== undefined) break;
      did = true;
      if (r.status === "retry") break;
    }
    for (const runId of await engine.active()) {
      if (stopping) break;
      const v = await engine.view(runId);
      if (!v) continue;
      const cur = v.current;
      // Work for an attempt that is no longer current stops (a cancel, a timeout).
      for (const running of agents.values()) {
        if (running.runId !== runId) continue;
        const still = cur.kind === "agent" && stageKey(cur.stage) === stageKey(running.stage);
        if (!still && !running.controller.signal.aborted) running.controller.abort();
      }
      if (cur.kind === "agent") {
        const key = `${runId}/${stageKey(cur.stage)}`;
        if (agents.has(key)) continue;
        // Leased to a worker that isn't running here: stalled once the lease runs out.
        if (cur.phase === "leased") {
          if (await reclaim(v, cur)) did = true;
          continue;
        }
        if (!hasSlot(v, cur)) continue;
        if (await startAgent(v, cur)) did = true;
      } else if (cur.kind === "gates") {
        if (passes.has(cur.passId)) continue;
        if (startPass(v, cur.passId)) did = true;
      } else if (cur.kind === "approval" && cur.approvalId === undefined) {
        if (await openApproval(v, cur.stage)) did = true;
      } else if (observeRun(v)) did = true;
    }
    // Work on runs that ended, and gate passes the run has moved past, stops.
    for (const running of agents.values()) {
      if (active.includes(running.runId) || running.controller.signal.aborted) continue;
      const v = await engine.view(running.runId);
      if (v && v.current.kind !== "agent") running.controller.abort();
    }
    for (const [passId, pass] of passes) {
      if (pass.controller.signal.aborted) continue;
      const v = await engine.view(pass.runId);
      const at = v?.current;
      if (at?.kind !== "gates" || at.passId !== passId) pass.controller.abort();
    }
    return did;
  }

  function inFlight(): Promise<void>[] {
    return [
      ...[...agents.values()].map((a) => a.done),
      ...[...passes.values()].map((p) => p.done),
      ...observing.values(),
    ];
  }

  return {
    tick,
    kick,
    /** Gates to re-run even if cached, for the next pass of a run (a person's `rerun_gate`). */
    rerun(passId: string, gates: string[]) {
      rerun.set(passId, gates);
    },
    inFlight: () => agents.size + passes.size + observing.size,
    /** Ticks until nothing is left to do and no work is in flight (tests, simulate). */
    async drain(maxRounds = 10_000) {
      for (let i = 0; i < maxRounds; i++) {
        // Work that finishes during a tick may leave work for the next one, so the drain ends
        // only after a tick that did nothing, with nothing in flight before or after it.
        const before = inFlight().length;
        const did = await tick();
        const pending = inFlight();
        if (!did && before === 0 && pending.length === 0) return;
        if (!did && pending.length > 0) await Promise.race(pending);
      }
      throw new Error("scheduler did not settle");
    },
    /** Loops until `signal` aborts, then stops every attempt and hands its lease back. */
    async run(signal: AbortSignal) {
      while (!signal.aborted) {
        try {
          const did = await tick();
          if (did) continue;
        } catch (error) {
          report(error);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.pollMs ?? 1000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
          signal.addEventListener("abort", () => wake?.(), { once: true });
        });
        wake = undefined;
      }
      stopping = true;
      for (const a of agents.values()) a.controller.abort();
      for (const p of passes.values()) p.controller.abort();
      observeStop.abort();
      await Promise.allSettled(inFlight());
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
