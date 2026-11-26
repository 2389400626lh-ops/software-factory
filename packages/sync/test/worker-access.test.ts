/**
 * The review's findings on a lease's evidence and access (P2-R1a), across the JSON loopback:
 *
 * - H6: a head is taken only from complete, frozen coordinator evidence: never from the report of
 *   a worker that holds no coordinator session, from push records the proxy cut short
 *   (`record_limit`), or from a proxy that can't freeze.
 * - H7: a revocation that fails (or an install whose answer was lost) is kept and retried, across
 *   a restart; a canceled attempt whose worker stopped renewing loses its access at the next
 *   sweep; a close whose freeze outlasts the lease accepts no head.
 * - H8 (pools): each claim is checked against the grant the transport proved for it, after a
 *   long poll too, not the pools of the welcome.
 * - M1: a report whose reply was lost is answered from its receipt after its lease ended, though
 *   its uploads would be refused now.
 * - The data-plane grant is installed with the lease's hard cap as its `maxExpiresAt` (P2-F18), so
 *   renewals move it with the lease, and never past the cap.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import {
  type AgentStageOutcome,
  type AttemptAssignment,
  compileFactory,
  gitChangeHash,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { factoryYaml, loadAgent, runnerYaml } from "../../workflow/test/fixture.ts";
import { WORKER_ROUTES } from "../src/contract.ts";
import {
  coordinatorFor,
  implementFlow,
  shaFor,
  tick,
  type Worker,
  workerFor,
} from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

async function claimed(w: Worker, id: string): Promise<AttemptAssignment> {
  const r = await w.claim(id);
  if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
}

function submitted(a: AttemptAssignment, head: string) {
  const git = {
    repo: a.request.repo.slug,
    ref: a.request.pushRef ?? "",
    baseRef: a.request.repo.baseRef,
    baseSha: a.request.repo.baseSha,
    headSha: head,
  };
  const outcome: AgentStageOutcome = {
    kind: "submitted",
    artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
    usage: { costUsd: 0.25 },
  };
  return { outcome };
}

async function one(options: Parameters<typeof coordinatorFor>[0] = {}) {
  const c = await coordinatorFor(options);
  const alice = workerFor(c, "alice-mbp");
  await alice.hello();
  const runId = await c.submit();
  return { c, alice, runId };
}

const sha = (n: number) => n.toString(16).padStart(40, "0");

describe("push evidence (H6)", () => {
  it("refuses a head from a worker granted no git session at the coordinator", async () => {
    const { c, alice, runId } = await one({ noGit: true });
    const a = await claimed(alice, "c-1");
    expect(a.access.git).toBeUndefined();
    const r = await alice.service.report("alice-mbp", a.lease.fence, submitted(a, sha(7)));
    expect(r).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect((await c.t.view(runId)).artifacts.change).toBeUndefined();
  });

  it("refuses push records the proxy cut short, and takes no head from them on close", async () => {
    const { c, alice, runId } = await one({ git: { maxRecords: 2 } });
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    const ref = a.request.pushRef ?? "";
    // Three pushes: the proxy keeps two, and marks the third as omitted. The last kept record
    // isn't the session's last push.
    for (const n of [1, 2, 3]) c.git.push(session, ref, sha(n));
    for (const head of [sha(2), sha(3)])
      expect(
        await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head)),
      ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    // Handed back at shutdown: the incomplete evidence names no accepted head either.
    expect((await alice.service.release("alice-mbp", a.lease.fence, "shutdown")).ok).toBe(true);
    expect(await c.t.scheduler.workers.acceptedHead(runId, ref)).toBeUndefined();
    expect((await c.t.view(runId)).artifacts.change).toBeUndefined();
  });

  it("refuses push records a proxy without freeze can't hold still", async () => {
    const { c, alice, runId } = await one({ git: { freeze: false } });
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    const r = await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head));
    expect(r).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect((await c.t.view(runId)).artifacts.change).toBeUndefined();
  });
});

describe("grant cleanup (H7)", () => {
  it("keeps a failed data-plane revocation and retries it, across a coordinator restart", async () => {
    const { c, alice } = await one();
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    const head = shaFor(a.request);
    c.git.push(session, a.request.pushRef ?? "", head);
    c.plane.failRevokes(1);
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    // The report is recorded and the lease closed, but the relay would still forward alice.
    expect(c.plane.allows("stable-alice-mbp", session)).toBe(true);
    expect((await c.t.scheduler.workers.lease(a.lease.leaseId))?.unrevoked).toEqual(["dataPlane"]);
    await c.restart();
    await tick(c, 1);
    expect(c.plane.allows("stable-alice-mbp", session)).toBe(false);
    expect((await c.t.scheduler.workers.lease(a.lease.leaseId))?.unrevoked).toBeUndefined();
  });

  it("revokes a data-plane grant whose install answered as failed but took effect", async () => {
    const { c, alice, runId } = await one();
    c.plane.ambiguousNext();
    expect(await alice.claim("c-1")).toMatchObject({ ok: false, error: { code: "unavailable" } });
    const installed = c.plane.grants();
    expect(installed).toHaveLength(1);
    expect(installed.every((g) => g.revoked)).toBe(true);
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(1);
  });

  it("revokes a canceled attempt's access at the next sweep, though its worker stopped renewing", async () => {
    const { c, alice, runId } = await one();
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    const requester = (await c.t.view(runId)).workItem.requester;
    expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    // Alice never renews again. Well before her lease's expiry, the sweep closes it.
    c.clock.now += 5_000;
    await tick(c, 1);
    expect(c.git.session(session)?.closed).toBe(true);
    expect(c.plane.allows("stable-alice-mbp", session)).toBe(false);
    expect(c.models.valid(c.models.nth(1))).toBe(false);
    expect(c.broker.revoked).toContainEqual([runId, a.lease.leaseId]);
    expect((await c.t.scheduler.workers.lease(a.lease.leaseId))?.closed?.why).toBe("canceled");
  });

  it("accepts no head from a close whose freeze outlasted the lease", async () => {
    const freezing = { takes: () => {} };
    const { c, alice, runId } = await one({ git: { onFreeze: () => freezing.takes() } });
    const a = await claimed(alice, "c-1");
    const ref = a.request.pushRef ?? "";
    c.git.push(a.access.git?.id ?? "", ref, shaFor(a.request));
    // The lease is live when the shutdown's release is checked; the freeze takes past its expiry.
    c.clock.now += 50_000;
    freezing.takes = () => {
      c.clock.now += 20_000;
    };
    expect((await alice.service.release("alice-mbp", a.lease.fence, "shutdown")).ok).toBe(true);
    expect(await c.t.scheduler.workers.acceptedHead(runId, ref)).toBeUndefined();
  });
});

describe("claims and the current grant (H8, pools)", () => {
  it("never grants from a pool removed from the worker's grant after its hello", async () => {
    const { alice } = await one();
    // The grant the transport proves for alice's next call no longer names the pool.
    alice.identity.pools = ["gpu"];
    expect(await alice.claim("c-1")).toEqual({ ok: true, value: null });
    // With the pool back in her grant, the attempt is hers.
    alice.identity.pools = ["local"];
    const back = await alice.claim("c-2");
    expect(back.ok && back.value?.lease.fence.holder).toBe("alice-mbp");
  });

  it("checks a long-polled claim against the grant as it is when an attempt becomes ready", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const polling = alice.claim("c-1", { waitMs: 600 });
    await new Promise((r) => setTimeout(r, 20));
    // Another call proves the narrower grant while the claim waits.
    alice.identity.pools = [];
    await alice.hello();
    await c.submit();
    c.t.scheduler.workers.kick();
    expect(await polling).toEqual({ ok: true, value: null });
  });
});

describe("a report replayed after its lease ended (M1)", () => {
  it("is answered from its receipt, without the uploads its closed lease would refuse", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    // The report lands, its answer doesn't.
    alice.link.loseOn(WORKER_ROUTES.report);
    expect(await alice.runner.poll()).toBe(true);
    await alice.settle();
    expect(await alice.outbox.list()).toHaveLength(1);
    expect((await c.t.view(runId)).artifacts.change).toBeDefined();
    // Long after: the lease is closed and expired; an upload under it is refused.
    c.clock.now += 3_600_000;
    alice.advance(3_600_000);
    await tick(c, 1);
    const sent = alice.link.requests.length;
    await alice.runner.poll();
    await alice.settle();
    expect(await alice.outbox.list()).toEqual([]);
    expect(alice.errors).toEqual([]);
    // One report, no upload.
    expect(alice.link.requests.slice(sent).filter((p) => p === WORKER_ROUTES.report)).toHaveLength(
      1,
    );
    expect(
      alice.link.requests.slice(sent).some((p) => p.startsWith("/sync/v1/worker/blobs/")),
    ).toBe(false);
    expect(ofType(await c.t.events(runId), "stage.completed")).toHaveLength(1);
  });

  it("uploads the blobs a replayed report is missing, then sends it again", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    // The first upload never reaches the coordinator: the report waits in the outbox.
    alice.link.dropOn("/sync/v1/worker/blobs/");
    expect(await alice.runner.poll()).toBe(true);
    await alice.settle();
    expect(await alice.outbox.list()).toHaveLength(1);
    // The replay is answered blob_missing, uploads, and is recorded.
    await alice.runner.poll();
    await alice.settle();
    expect(await alice.outbox.list()).toEqual([]);
    expect(alice.errors).toEqual([]);
    await tick(c);
    expect((await c.t.view(runId)).status).toBe("succeeded");
  });
});

describe("the data-plane grant's renewals (P2-F18)", () => {
  it("move with the lease up to the hard cap, and never past it", async () => {
    // A one-minute attempt: its hard cap is ten minutes after that.
    const spec = implementFlow.data as { spec: { stages: Record<string, unknown>[] } };
    const flow = {
      ...implementFlow,
      data: {
        ...spec,
        spec: {
          ...spec.spec,
          stages: spec.spec.stages.map((st) => ({ ...st, limits: { max_minutes: 1 } })),
        },
      },
    };
    const compiled = await compileFactory([factoryYaml(), runnerYaml, flow], { loadAgent });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const { c, alice } = await one({ factory: compiled.value });
    const granted = c.clock.now;
    const a = await claimed(alice, "c-1");
    expect(a.request.limits.maxMinutes).toBe(1);
    const cap = granted + 660_000;
    const grant = () => c.plane.grant(`dp:${a.lease.leaseId}`);
    expect(grant()?.maxExpiresAt).toBe(cap);
    const seen: number[] = [];
    // Every 45 s until the last renewal before the cap, whose lease outlasts the cap.
    while (c.clock.now + 45_000 < cap) {
      c.clock.now += 45_000;
      const renewed = await alice.service.renew("alice-mbp", a.lease.fence);
      if (!renewed.ok) throw new Error(`renewal refused: ${JSON.stringify(renewed)}`);
      seen.push(grant()?.expiresAt ?? 0);
      // Before the cap, the grant moves with the lease; at the cap, it stays there.
      expect(grant()?.expiresAt).toBe(Math.min(renewed.value.expiresAt, cap));
    }
    expect(Math.max(...seen)).toBe(cap);
    expect(seen.length).toBe(14);
    expect(c.errors.map(String)).toEqual([]);
    expect(c.plane.allows("stable-alice-mbp", a.access.git?.id ?? "")).toBe(true);
    c.clock.now = cap;
    expect(c.plane.allows("stable-alice-mbp", a.access.git?.id ?? "")).toBe(false);
  });
});
