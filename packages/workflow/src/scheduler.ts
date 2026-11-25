/**
 * The one-process scheduler: it hands each kind of work to its interface and reports the result
 * back as a command. Each round (`tick`):
 *
 * 1. fires due timers (approval reminders and expiry, wait deadlines, effect retries);
 * 2. dispatches outbox effects to their `Effector` (`effect_started` first, under the effector's
 *    actor and approval; the result is decided in the transaction that finishes the outbox row);
 * 3. walks the active runs: an agent attempt with no worker gets a lease (core's worker lease on
 *    the run stream) and runs through the `AgentStageExecutor` with heartbeats; an attempt whose
 *    lease expired (a crashed worker) is claimed again and re-run, with the last exported resume
 *    bundle; a gate pass runs through the `GatePassRunner`; an approval stage is opened with its
 *    resolver inputs; work for an attempt that is no longer current (a cancel) is aborted.
 *
 * Agent stages and gate passes run in the background and report when they finish. `run(signal)`
 * loops until the signal aborts, then stops every attempt, hands its lease back (so the next
 * start picks it up at once) and returns.
 */
import type { AgentStage, Principal, StageInstance } from "@agentrail/contracts";
import type { Effect, Fence, Json } from "@agentrail/core";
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
import { limitsOf, type OutcomeBody, resolveAgent } from "./decide.ts";
import { type EffectJob, effectActor, SYSTEM } from "./domain.ts";
import { gitChangeOf, runStream, type WorkflowEngine } from "./engine.ts";
import { type Current, currentChange, type RunView, stageKey } from "./state.ts";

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
};

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createScheduler(options: SchedulerOptions) {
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
  let stopping = false;
  let wake: (() => void) | undefined;
  const report = (e: unknown) => options.onError?.(e);

  function kick() {
    wake?.();
  }

  // ── Effects ────────────────────────────────────────────────────────────────────────────────

  async function deliver(effect: Effect): Promise<Json> {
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
    await engine.handle({
      key: `effect-start:${effect.key}`,
      stream: runStream(job.runId),
      actor,
      body: { type: "effect_started", key: job.idempotencyKey },
    });
    const after = await engine.view(job.runId);
    const started = after?.effects[job.idempotencyKey];
    if (!after || started?.status !== "started") return { skipped: true };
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

  // ── Agent stages ───────────────────────────────────────────────────────────────────────────

  async function text(hash: string | undefined): Promise<string | undefined> {
    if (hash === undefined) return undefined;
    const blob = await engine.options.blobs.get(hash);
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
    const pool = config.pools[r.pool];
    if (!agent || !runner || !pool)
      return {
        ok: false,
        error: {
          code: "config_missing",
          message: `agent ${r.agentName}, runner ${r.runner} or pool ${r.pool} is missing`,
        },
      };
    if (!v.workItem.repo)
      return {
        ok: false,
        error: { code: "no_repo", message: "the work item names no repository" },
      };
    const repo = await options.resolveRepo(v.workItem.repo, signal);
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
    const pushRef =
      outputs.some((o) => o.type === "git/change") && r.permissions === "workspace_write"
        ? `refs/heads/factory/${v.runId}/${stage.id}`
        : undefined;
    let feedback: AgentStageRequest["feedback"];
    if (cur.feedback) {
      const body = cur.feedback.text ?? (await text(cur.feedback.hash));
      feedback = {
        cause: cur.feedback.cause,
        text: body ?? `The previous attempt was sent back (${cur.feedback.cause}).`,
        ...(cur.feedback.hash === undefined ? {} : { hash: cur.feedback.hash }),
      };
    }
    let resume: AgentStageRequest["resume"];
    const bundle = await text(cur.resume);
    if (bundle !== undefined) {
      try {
        resume = JSON.parse(bundle);
      } catch {
        resume = undefined;
      }
    }
    const limits = v.limits ?? limitsOf(config);
    const status = engine.deps.budget.status(
      limits,
      v.usage,
      Date.parse(v.createdAt),
      engine.clock(),
    );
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
        pool: { name: r.pool, spec: pool },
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
      agents.size >= maxConcurrent ||
      now?.kind !== "agent" ||
      now.phase !== "ready" ||
      stageKey(now.stage) !== stageKey(cur.stage)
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
    const built = await buildRequest(v, cur, controller.signal);
    let outcome: AgentStageOutcome;
    let lost = false;
    if (!built.ok) {
      outcome = { kind: "failed", error: built.error, retryable: true, usage: { costUsd: 0 } };
    } else {
      try {
        outcome = await options.executor.run(built.value, {
          signal: controller.signal,
          heartbeatMs,
          async heartbeat() {
            const renewed = await core.leases.renew(fence, ttl);
            if (!renewed.ok) lost = true;
            return renewed.ok;
          },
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
    const { body, change } = await toBody(outcome);
    const reported = await engine.handle(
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
    if (!reported.ok) report(new Error(`outcome for ${leaseId} not recorded: ${reported.error}`));
    await core.leases.release(fence);
  }

  // ── Gate passes and approvals ──────────────────────────────────────────────────────────────

  function startPass(v: RunView, passId: string) {
    const pass = v.passes[passId];
    const config = engine.config(v.configDigest);
    const change = gitChangeOf(v, pass?.artifactHash);
    if (!pass || !config || !change) return false;
    const stage = config.definition.spec.stages.find((s) => s.id === pass.stage.id);
    const gates =
      stage && (stage.kind === "agent" || stage.kind === "gate") ? (stage.gates ?? []) : [];
    const controller = new AbortController();
    const extra = rerun.get(passId);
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

  async function tick(): Promise<boolean> {
    let did = false;
    const active = await engine.active();
    for (const runId of active) await engine.prepare(runId);
    while (await core.fireTimer()) did = true;
    for (;;) {
      const r = await core.dispatch(deliver, options.effectVisibilityMs ?? 300_000);
      if (r.status === "idle") break;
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
        if (agents.size >= maxConcurrent) continue;
        if (await startAgent(v, cur)) did = true;
      } else if (cur.kind === "gates") {
        if (passes.has(cur.passId)) continue;
        if (startPass(v, cur.passId)) did = true;
      } else if (cur.kind === "approval" && cur.approvalId === undefined) {
        if (await openApproval(v, cur.stage)) did = true;
      }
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
    return [...[...agents.values()].map((a) => a.done), ...[...passes.values()].map((p) => p.done)];
  }

  return {
    tick,
    kick,
    /** Gates to re-run even if cached, for the next pass of a run (a person's `rerun_gate`). */
    rerun(passId: string, gates: string[]) {
      rerun.set(passId, gates);
    },
    inFlight: () => agents.size + passes.size,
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
      await Promise.allSettled(inFlight());
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
