import { setTimeout as delay } from "node:timers/promises";
import type { Actor } from "@agentrail/contracts";
import type { Fence, Json } from "@agentrail/core";
import { digestOf } from "../canonical.ts";
import type {
  PreviewViewer,
  PreviewViewerRequest,
  Result,
  ReviewAssignment,
  ReviewDatabase,
  ReviewRunner,
  ReviewView,
  StartReview,
  WorkClaim,
  WorkerRefusal,
} from "../contract.ts";
import { resolveAgent } from "../decide/agent-profile.ts";
import {
  activeReview,
  type ReviewBody,
  type ReviewRecord,
  reviewTarget,
} from "../decide/review-previews.ts";
import { sameFence } from "../dispatch-records.ts";
import { agentPool } from "../dispatch-request.ts";
import { SYSTEM } from "../domain.ts";
import { runStream, userActor } from "../engine.ts";
import { agentStageOf } from "../fanout.ts";
import { durationMs } from "../simple.ts";
import { agentAttempts, previewIdOf } from "../state.ts";
import { gitSessionIdOf } from "./access.ts";
import { awhile, type DispatchContext } from "./context.ts";
import type { ControlCaller } from "./control.ts";
import { live, renewCapped } from "./lease.ts";
import { fits, grantNow, reserve } from "./matching.ts";
import type { WorkerGrant } from "./options.ts";
import { personOnTailnet, previewUrl } from "./previews.ts";
import { ok, refuse, writer } from "./refusals.ts";

export interface ReviewRuntime {
  /** The operator's tested provider, image, resources, isolated read-only mounts and gated ingress. */
  supports(worker: string, runner: ReviewRunner): boolean;
  limits?: { principal: number; team: number };
  fetchReach?(worker: WorkerGrant, runner: ReviewRunner): "loopback" | "docker";
  database(hook: string): ReviewDatabase | undefined;
  bind(worker: string, fence: Fence, reviewId: string, binding: Uint8Array): Promise<void>;
  destroy(worker: string, fence: Fence, reviewId: string): Promise<void>;
}
function publicView(r: ReviewRecord): ReviewView {
  const { stage, reviewId, requestedBy, state, artifactHash, headSha, expiresAt, reason } = r;
  return {
    stage,
    reviewId,
    requestedBy,
    state,
    artifactHash,
    headSha,
    expiresAt,
    ...(reason ? { reason } : {}),
    ...(state === "open" && r.url && r.previewId ? { url: r.url, previewId: r.previewId } : {}),
  };
}
export function reviewService(ctx: DispatchContext) {
  let runtime: ReviewRuntime | undefined;
  const { engine, core, clock } = ctx;
  const slots = new Map<string, () => void>();
  const preparing = new Map<string, Promise<Result<ReviewAssignment | null, WorkerRefusal>>>();
  const settingUp = new Set<string>();
  const issued = new Map<string, ReviewAssignment>();
  const conflict = () => refuse("stale_fence", "The review target or lease is no longer current.");
  async function record(runId: string, actor: Actor, key: string, body: ReviewBody) {
    const r = await engine.handle({
      key: `review:${digestOf([runId, actor, key])}`,
      stream: runStream(runId),
      actor,
      body: body as unknown as Json,
    });
    return r.ok && r.ids.length > 0 ? ok(true) : conflict();
  }
  async function rows() {
    return (await core.projections("")).reviewQueue as unknown as ReviewRecord[];
  }
  async function source(r: Pick<ReviewRecord, "runId" | "stage">) {
    const ids = await ctx.records.attempt(r.runId, r.stage);
    const last = ids.at(-1);
    const recorded = last && (await ctx.records.get(last));
    if (recorded) {
      const { request } = recorded;
      return {
        request,
        upstream: async () => request.repo.cloneUrl,
        reach: (worker: WorkerGrant) =>
          ctx.access.git?.reach(request, worker) ?? ("loopback" as const),
      };
    }
    // A verify-only / imported change can have no local producer lease. Use the run's
    // pinned defaults and routing, and resolve only its own repository at fetch time.
    const v = await engine.prepare(r.runId);
    const config = v && engine.config(v.configDigest);
    if (!v?.workItem.repo || !config || reviewTarget(v)?.repo !== v.workItem.repo) return;
    const stage = agentStageOf(config.definition.spec.stages, r.stage) ?? {
      id: r.stage.id,
      kind: "agent" as const,
      outputs: [],
    };
    const selection = resolveAgent(v, config, engine.deps, stage);
    const runner = config.runners[selection.runner],
      pool = config.pools[selection.pool];
    if (!runner || !pool) return;
    const slug = v.workItem.repo;
    return {
      request: {
        runner: { name: selection.runner, spec: runner },
        pool: { name: selection.pool, spec: pool },
        harness: selection.harness,
        repo: { slug },
      },
      upstream: async () => {
        const repo = await ctx.options.resolveRepo(slug, AbortSignal.timeout(ctx.requestPrepareMs));
        if (!repo.ok) throw Error("Review repository unavailable.");
        return repo.value.cloneUrl;
      },
      reach: (worker: WorkerGrant) =>
        runtime?.fetchReach?.(worker, runner as ReviewRunner) ??
        (pool.providers.some((p) => p.type === "docker")
          ? ("docker" as const)
          : ("loopback" as const)),
    };
  }
  async function start(runId: string, c: ControlCaller, request: StartReview) {
    const key = digestOf([c.actor.kind, c.actor.id, request.key]);
    const id = `rv_${digestOf([runId, key]).slice(7, 39)}`;
    const access = await engine.runAndDirectory(runId);
    if (
      !access.run ||
      (access.directory?.mode === "team"
        ? !access.directory.canActAs?.(c.proof, c.actor, "read")
        : c.actor.id !== engine.deps.identity.owner.id)
    )
      return refuse("not_allowed", "Read access is required.");
    const previous = access.run.reviewKeys?.[key];
    if (!previous) {
      const view = await engine.view(runId);
      const target = view && reviewTarget(view);
      if (
        !target ||
        target.headSha !== request.headSha ||
        target.artifactHash !== request.artifactHash
      )
        return conflict();
      const rec = await source({ runId, stage: target.stage });
      const runner = rec?.request.runner.spec as ReviewRunner | undefined;
      const hook = runner?.preview?.db_branch?.hook;
      if (
        !runtime ||
        !runner?.preview?.command ||
        rec?.request.pool.spec.providers.every((p) => p.isolation === "direct") ||
        runner.secrets?.length ||
        (hook && !runtime.database(hook)) ||
        !Array.from(ctx.welcomed).some(
          ([w, h]) => h.hello.reviewPreview && runtime?.supports(w, runner),
        )
      )
        return refuse("not_allowed", "No worker supports a read-only preview for this runner.");
    }
    const r = await record(runId, userActor(c.actor), key, {
      op: "start",
      type: "review",
      reviewId: id,
      request,
      by: c.actor,
      proof: c.proof,
      ...(runtime?.limits ? { limits: runtime.limits } : {}),
    });
    if (!r.ok) return r;
    const run = await engine.view(runId);
    const row = run?.reviews?.[run.reviewKeys?.[key] ?? ""];
    return row ? ok(publicView(row)) : conflict();
  }
  const cleaning = new Map<string, Promise<void>>();
  function clean(r: ReviewRecord) {
    const existing = cleaning.get(r.reviewId);
    if (existing) return awhile(ctx, existing);
    const job = dispose(r)
      .catch(() => ctx.onError(Error("Review cleanup will be retried.")))
      .finally(() => cleaning.delete(r.reviewId));
    cleaning.set(r.reviewId, job);
    return awhile(ctx, job);
  }
  async function dispose(r: ReviewRecord) {
    if (
      settingUp.has(r.reviewId) ||
      !r.fence ||
      !r.leaseId ||
      !runtime ||
      (await writer(ctx, "Not coordinator."))
    )
      return;
    await runtime.destroy(r.fence.holder, r.fence, r.reviewId);
    if (!ctx.access.git) return;
    await ctx.access.git.proxy.close(gitSessionIdOf(r.leaseId));
    if (r.hook) {
      const db = runtime.database(r.hook);
      if (!db) return;
      await db.drop({ reviewId: r.reviewId });
    }
    await core.leases.release(r.fence);
    slots.get(r.reviewId)?.();
    slots.delete(r.reviewId);
    issued.delete(JSON.stringify([r.fence.holder, r.claimId]));
    await record(r.runId, SYSTEM.scheduler, `clean:${r.reviewId}`, {
      type: "review",
      op: "cleaned",
      reviewId: r.reviewId,
    });
  }
  async function end(r: ReviewRecord, reason: "failed" | "expired" | "stopped" | "superseded") {
    const ended = await record(r.runId, SYSTEM.scheduler, `end:${r.reviewId}:${reason}`, {
      type: "review",
      op: "end",
      reviewId: r.reviewId,
      reason,
    });
    if (ended.ok) await clean(r);
    return ended;
  }
  async function stop(runId: string, c: ControlCaller, id: string) {
    const r = await record(runId, userActor(c.actor), `stop:${id}`, {
      type: "review",
      op: "stop",
      reviewId: id,
      by: c.actor,
      proof: c.proof,
    });
    const row = (await engine.view(runId))?.reviews?.[id];
    if (row && !activeReview(row) && row.cleanup) await clean(row);

    return r;
  }
  async function under(worker: string, fence: Fence) {
    if (worker !== fence.holder || !fence.stream.startsWith("review:")) return;
    const id = fence.stream.slice(7);
    const row = (await rows()).find((r) => r.reviewId === id);
    if (!row?.fence || !sameFence(row.fence, fence)) return;
    const run = await engine.view(row.runId);
    const r = run?.reviews?.[id];
    const t = run && reviewTarget(run);
    if (
      !r ||
      !activeReview(r) ||
      !t ||
      t.artifactHash !== r.artifactHash ||
      t.headSha !== r.headSha ||
      r.expiresAt <= clock() ||
      !(await live(ctx, fence)).live
    )
      return;
    return r;
  }
  async function claimOne(
    worker: string,
    claim: WorkClaim,
  ): Promise<Result<ReviewAssignment | null, WorkerRefusal>> {
    const key = JSON.stringify([worker, claim.claimId]);
    const said = ctx.welcomed.get(worker);
    const git = ctx.access.git;
    if (!runtime || !git?.proxy.extend || !said?.hello.reviewPreview || claim.free < 1)
      return ok(null);
    const grant = await grantNow(ctx, worker);
    if (!grant.ok) return grant;
    const prior = issued.get(key);
    if (prior) {
      const row = await under(worker, prior.lease.fence);
      const src = row && (await source(row));
      if (
        !src ||
        !runtime.supports(worker, prior.runner) ||
        !fits(
          grant.value,
          said,
          {
            ...src.request.pool,
            limit: src.request.pool.spec.max_concurrent_runs,
            harness: src.request.harness,
            mcp: false,
          },
          "review",
        )
      )
        return conflict();
      const remainingMs = Math.min(prior.lease.expiresAt, prior.fetch.expiresAt) - clock();
      return remainingMs > 0
        ? ok({ ...prior, lease: { ...prior.lease, remainingMs } })
        : conflict();
    }
    // Prefer an agent attempt the same worker could run, even across runs.
    const available = async () => {
      for (const id of await engine.active()) {
        const v = await engine.view(id);
        if (!v) continue;
        for (const a of agentAttempts(v))
          if (a.phase === "ready" && fits(grant.value, said, agentPool(engine, v, a))) return false;
      }
      return true;
    };
    for (const row of await rows()) {
      if (row.fence?.holder === worker && row.claimId === claim.claimId) return conflict();
      if (row.state !== "queued" || row.expiresAt <= clock()) continue;
      const src = await source(row);
      const runner = src?.request.runner.spec as ReviewRunner | undefined;
      if (
        !src ||
        runner?.secrets?.length ||
        !runner?.preview?.command ||
        !runtime.supports(worker, runner)
      )
        continue;
      const pool = {
        ...src.request.pool,
        spec: src.request.pool.spec,
        limit: src.request.pool.spec.max_concurrent_runs,
        harness: src.request.harness,
        mcp: false,
      };
      if (
        (claim.pools && !claim.pools.includes(pool.name)) ||
        !fits(grant.value, said, pool, "review")
      )
        continue;
      const free = await reserve(
        ctx,
        `review:${row.reviewId}`,
        pool,
        worker,
        !!runner.exclusive,
        available,
      );
      if (!free) continue;
      const claimed = await core.leases.claim(`review:${row.reviewId}`, worker, ctx.ttl);
      if (!claimed.ok) {
        free();
        continue;
      }
      const { stream, holder, epoch, generation } = claimed.lease;
      const fence = { stream, holder, epoch, generation };
      const leaseId = `${row.reviewId}:review:1:g${generation}e${epoch}` as const;
      const cap = clock() + Math.min(1800000, durationMs(runner.lifetime?.ttl) ?? 1800000);
      const hook = runner.preview.db_branch?.hook;
      const assigned = await record(row.runId, SYSTEM.scheduler, `claim:${leaseId}`, {
        type: "review",
        op: "claim",
        reviewId: row.reviewId,
        fence,
        leaseId,
        claimId: claim.claimId,
        pool: pool.name,
        exclusive: !!runner.exclusive,
        cap,
        ...(hook ? { hook } : {}),
      });
      if (!assigned.ok) {
        free();
        await core.leases.release(fence);
        continue;
      }
      slots.set(row.reviewId, free);
      const r = { ...row, fence, leaseId, claimId: claim.claimId, ...(hook ? { hook } : {}) };
      settingUp.add(r.reviewId);
      try {
        if (!(await under(worker, fence))) throw Error("Review ended");
        if (hook) {
          const db = runtime.database(hook);
          if (!db) throw Error("Unavailable hook");
          const { binding } = await db.ensure({
            reviewId: r.reviewId,
            headSha: r.headSha,
            expiresAt: cap,
          });
          if (!(await under(worker, fence))) throw Error("Ended");
          await runtime.bind(worker, fence, r.reviewId, binding);
        }
        const g = await grantNow(ctx, worker);
        if (!g.ok || !fits(g.value, said, pool, "review") || !(await under(worker, fence)))
          throw Error("Grant ended");
        const opened = await git.proxy.open({
          id: gitSessionIdOf(leaseId),
          runId: r.runId,
          stage: r.stage,
          repo: src.request.repo.slug,
          upstream: await src.upstream(),
          pushRefs: [],
          credential: (s) => git.credential(src.request.repo.slug, s),
          expiresAt: Math.min(cap, claimed.lease.expires),
          maxExpiresAt: cap,
          reach: src.reach(g.value),
        });
        if (!opened.ok || !(await under(worker, fence))) throw Error("Grant ended");
        const expiresAt = Math.min(cap, opened.value.expiresAt, claimed.lease.expires);
        const remainingMs = expiresAt - clock();
        if (remainingMs <= 0) throw Error("Expired");
        const a = {
          claimId: claim.claimId,
          reviewId: r.reviewId,
          runId: r.runId,
          stage: r.stage,
          target: { headSha: r.headSha, artifactHash: r.artifactHash },
          repo: src.request.repo.slug,
          runner,
          fetch: opened.value,
          lease: {
            leaseId,
            fence,
            expiresAt,
            remainingMs,
            ttlMs: remainingMs,
            heartbeatMs: ctx.heartbeatMs,
          },
        };
        issued.set(key, a);
        return ok(a);
      } catch {
        await end(r, "failed");
        return refuse("unavailable", "Review setup failed.");
      } finally {
        settingUp.delete(r.reviewId);
        const latest = (await engine.view(r.runId))?.reviews?.[r.reviewId];
        if (latest?.cleanup) await clean(latest);
      }
    }
    return ok(null);
  }
  function claim(worker: string, b: WorkClaim, signal: AbortSignal = new AbortController().signal) {
    const key = JSON.stringify([worker, b.claimId]);
    const existing = preparing.get(key);
    if (existing) return existing;
    const work = (async () => {
      const until = performance.now() + Math.min(30000, Math.max(0, b.waitMs));
      do {
        if (signal.aborted) return ok(null);
        const result = await claimOne(worker, b);
        if (!result.ok || result.value || performance.now() >= until) return result;
        await delay(Math.min(250, until - performance.now()), undefined, { signal }).catch(
          () => {},
        );
      } while (!signal.aborted);
      return ok(null);
    })().finally(() => preparing.delete(key));
    preparing.set(key, work);
    return work;
  }
  async function renew(worker: string, f: Fence) {
    const r = await under(worker, f);
    if (!r?.leaseId || !ctx.access.git?.proxy.extend) return conflict();
    const l = await renewCapped(ctx, f, r.expiresAt);
    if (!l.ok) return conflict();
    const g = await ctx.access.git.proxy.extend(gitSessionIdOf(r.leaseId), l.lease.expires);
    if (!g.ok) return conflict();
    issued.delete(JSON.stringify([worker, r.claimId]));
    return ok({
      leaseId: r.leaseId,
      expiresAt: l.lease.expires,
      ttlMs: Math.max(0, l.lease.expires - clock()),
    });
  }
  async function publish(worker: string, f: Fence, b: { url: string; port: number }) {
    const r = await under(worker, f);
    if (!r?.leaseId) return conflict();
    const src = await source(r);
    if (b.port !== src?.request.runner.spec.preview?.port) return conflict();
    const { directory } = await engine.runAndDirectory(r.runId);
    const origin = previewUrl(
      ctx,
      b.url,
      worker,
      ctx.grants.get(worker)?.grant,
      directory?.mode === "team",
    );
    if (!origin.ok) return refuse("invalid_report", origin.reason);
    const id = previewIdOf(r.leaseId, b.port);
    const ack = await record(r.runId, SYSTEM.scheduler, `publish:${id}`, {
      type: "review",
      op: "publish",
      reviewId: r.reviewId,
      previewId: id,
      url: origin.origin,
      port: b.port,
      leaseId: r.leaseId,
    });
    return ack.ok ? ok({ previewId: id }) : ack;
  }
  async function viewer(
    worker: string,
    f: Fence,
    b: PreviewViewerRequest,
  ): Promise<Result<PreviewViewer, WorkerRefusal>> {
    const r = await under(worker, f);
    if (!r) return conflict();
    const { directory, run } = await engine.runAndDirectory(r.runId);
    if (
      !personOnTailnet(b.identity) ||
      directory?.mode !== "team" ||
      run?.reviews?.[r.reviewId]?.state !== "open" ||
      r.previewId !== b.previewId
    )
      return ok({ allowed: false as const, reason: "Review is unavailable." });
    const p = directory.resolve(b.identity);
    return p.kind === "user" && directory.can(p, "read")
      ? ok({ allowed: true as const, principal: p })
      : ok({ allowed: false as const, reason: "Read access required." });
  }
  async function sweep() {
    if (await writer(ctx, "Not coordinator.")) return;
    for (const r of await rows()) {
      if (r.cleanup) {
        await clean(r);
        continue;
      }
      if (
        r.expiresAt <= clock() ||
        (r.fence && (!slots.has(r.reviewId) || !(await live(ctx, r.fence)).live))
      )
        await end(r, "expired");
    }
  }
  async function listing(runId: string) {
    const records = Object.values((await engine.view(runId))?.reviews ?? {});
    const reviews: ReviewView[] = [];
    const previews = [];
    for (const r of records) {
      const expired =
        activeReview(r) &&
        (r.expiresAt <= clock() || (r.fence && !(await live(ctx, r.fence)).live));
      const v = publicView(expired ? { ...r, state: "closed", reason: "expired" } : r);
      reviews.push(v);
      if (v.url && v.previewId && r.openedAt && r.port)
        previews.push({
          previewId: v.previewId,
          stage: v.stage,
          url: v.url,
          port: r.port,
          openedAt: r.openedAt,
          review: { reviewId: r.reviewId, artifactHash: r.artifactHash, headSha: r.headSha },
        });
    }
    return { previews, reviews };
  }
  return {
    start,
    stop,
    claim,
    renew,
    publish,
    viewer,
    sweep,
    listing,
    async list(runId: string) {
      return (await listing(runId)).reviews;
    },
    async release(worker: string, f: Fence) {
      const r = await under(worker, f);
      if (!r?.leaseId) return conflict();
      const ack = await end(r, "stopped");
      return ack.ok ? ok({ leaseId: r.leaseId }) : ack;
    },
    async failed(worker: string, f: Fence, previewId: string) {
      const r = await under(worker, f);
      if (
        !r?.leaseId ||
        previewId !==
          previewIdOf(r.leaseId, (await source(r))?.request.runner.spec.preview?.port ?? 0)
      )
        return conflict();
      const ack = await end(r, "failed");
      return ack.ok ? ok({ previewId }) : ack;
    },
    configure(port: ReviewRuntime) {
      runtime = port;
      // Revoke open viewers as soon as the commit closing their review becomes visible.
      return core.subscribe(() => {
        if (slots.size)
          void rows()
            .then((items) => Promise.all(items.filter((r) => r.cleanup).map(clean)))
            .catch(ctx.onError);
      });
    },
  };
}
