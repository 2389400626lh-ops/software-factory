/**
 * ADR-0014's claims (problem 6) and joining, across the JSON loopback: two workers, a lost
 * assignment reply, a retried claim id from the same worker and from another, a retry after the
 * lease ended and one after a coordinator restart; hello refusals and pool tags from the grant.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { coordinatorFor, factoryWith, tick, workerFor } from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

describe("claims", () => {
  it("gives a ready attempt to one worker, and nothing to the other", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    expect((await alice.hello()).ok).toBe(true);
    expect((await bob.hello()).ok).toBe(true);
    const runId = await c.submit();
    const first = await alice.claim("c-alice-1");
    expect(first.ok && first.value?.request.runId).toBe(runId);
    expect(await bob.claim("c-bob-1")).toEqual({ ok: true, value: null });
    if (!first.ok || !first.value) throw new Error("no assignment");
    const a = first.value;
    expect(a.lease.leaseId).toBe(`${runId}:implement:1:g1e${a.lease.fence.epoch}`);
    expect(a.lease.fence.holder).toBe("alice-mbp");
    expect(a.lease.remainingMs).toBe(a.lease.ttlMs);
    expect(a.access.git?.id).toMatch(/^s_/);
    expect(a.access.model?.token).toMatch(/^test-token-model-/);
    // A worker behind the relay gets a data-plane grant binding its stable key to the session.
    expect(c.plane.allows("stable-alice-mbp", a.access.git?.id ?? "")).toBe(true);
    expect(c.plane.allows("stable-bob-mbp", a.access.git?.id ?? "")).toBe(false);
    const events = await c.t.events(runId);
    expect(
      ofType(events, "lease.granted").map((e) => (e.payload as { worker: string }).worker),
    ).toEqual(["alice-mbp"]);
  });

  it("answers a retried claim id with the same assignment and less time, to that worker only", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    await alice.hello();
    await bob.hello();
    await c.submit();
    // The first answer is lost on the way back.
    alice.link.lose();
    const lost = await alice.claim("c-1");
    expect(lost).toMatchObject({ ok: false, error: { code: "unavailable" } });
    c.clock.now += 15_000;
    const again = await alice.claim("c-1");
    if (!again.ok || !again.value) throw new Error(`no assignment: ${JSON.stringify(again)}`);
    expect(again.value.lease.remainingMs).toBe(again.value.lease.ttlMs - 15_000);
    expect(again.value.claimId).toBe("c-1");
    // The same id from another worker gets nothing of it.
    expect(await bob.claim("c-1")).toEqual({ ok: true, value: null });
    const third = await alice.claim("c-1");
    expect(third.ok && third.value?.lease.leaseId).toBe(again.value.lease.leaseId);
    // Once the lease has ended, a retry is refused, credentials and all.
    c.clock.now += 60_000;
    const late = await alice.claim("c-1");
    expect(late).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(JSON.stringify(late)).not.toContain("test-secret");
  });

  it("releases a lease whose claim reply was lost across a coordinator restart; it runs once elsewhere", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    await alice.hello();
    const runId = await c.submit();
    alice.link.lose();
    expect(await alice.claim("c-1")).toMatchObject({ ok: false, error: { code: "unavailable" } });
    const granted = c.git.sessions().at(-1);
    expect(granted?.closed).toBe(false);
    await c.restart();
    // The reply's secrets didn't survive: the retried claim releases the lease.
    await alice.hello();
    const retried = await alice.claim("c-1");
    expect(retried).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "released" },
    });
    expect(granted?.closed).toBe(true);
    let events = await c.t.events(runId);
    expect(ofType(events, "lease.released").at(-1)?.payload).toMatchObject({
      reason: "handed_over",
    });
    // The attempt is offered again at once, and runs once, on bob.
    await bob.hello();
    expect(await bob.runner.poll()).toBe(true);
    await bob.settle();
    await tick(c);
    events = await c.t.events(runId);
    expect(ofType(events, "stage.completed")).toHaveLength(1);
    expect((await c.t.view(runId)).status).toBe("succeeded");
    expect(bob.executor.requests).toHaveLength(1);
    expect(alice.executor.requests).toHaveLength(0);
  });

  it("revokes the session and releases the lease when a grant's token or data-plane grant fails", async () => {
    for (const failing of ["model", "plane"] as const) {
      const c = await coordinatorFor();
      const alice = workerFor(c, "alice-mbp");
      await alice.hello();
      const runId = await c.submit();
      if (failing === "model") c.models.failNext();
      else c.plane.failNext();
      const refused = await alice.claim("c-1");
      expect(refused).toMatchObject({ ok: false, error: { code: "unavailable" } });
      const session = c.git.sessions().at(-1);
      expect(session?.closed).toBe(true);
      const events = await c.t.events(runId);
      expect(ofType(events, "lease.released")).toHaveLength(1);
      // Nothing is stranded: the next claim gets the attempt.
      const next = await alice.claim("c-2");
      expect(next.ok && next.value?.request.runId).toBe(runId);
    }
  });
});

describe("hello", () => {
  it("refuses an identity whose grant allows none of the pools it offers", async () => {
    const c = await coordinatorFor();
    const gpu = workerFor(c, "gpu-box", { pools: ["gpu"] });
    expect(await gpu.hello()).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    // A claim without a welcome is refused too.
    expect(await gpu.claim("c-1")).toMatchObject({ ok: false, error: { code: "not_allowed" } });
  });

  it("lets a person's own machine offer only default-deny sandbox providers", async () => {
    const c = await coordinatorFor();
    const laptop = workerFor(c, "alice-laptop", {
      owner: "alice",
      hello: { providers: ["docker", "local"] },
    });
    expect(await laptop.hello()).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    const careful = workerFor(c, "alice-laptop", {
      owner: "alice",
      hello: { providers: ["docker"] },
    });
    expect((await careful.hello()).ok).toBe(true);
    // A tagged node may offer any provider.
    const tagged = workerFor(c, "build-box", { hello: { providers: ["docker", "local"] } });
    expect((await tagged.hello()).ok).toBe(true);
  });

  it("matches a pool's worker tags against the grant's tags, never the worker's own", async () => {
    const factory = await factoryWith({
      local: {
        providers: [{ type: "docker", isolation: "container" }],
        worker_tags: ["macos"],
      },
    });
    const c = await coordinatorFor({ factory });
    const linux = workerFor(c, "linux-box");
    const mac = workerFor(c, "mac-mini", { tags: ["macos"] });
    const welcome = await linux.hello();
    expect(welcome.ok && welcome.value.tags).toEqual([]);
    expect((await mac.hello()).ok && true).toBe(true);
    await c.submit();
    expect(await linux.claim("c-1")).toEqual({ ok: true, value: null });
    const claimed = await mac.claim("c-2");
    expect(claimed.ok && claimed.value?.lease.fence.holder).toBe("mac-mini");
  });
});
