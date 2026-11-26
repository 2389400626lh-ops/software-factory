/**
 * The re-check P2-R1f's findings on the handover (P2-F27), across the JSON loopback, with the
 * coordinator's clocks driven by the test:
 *
 * - High 1: a replayed claim never shortens a lease its worker already renewed: core's renewal
 *   keeps the later expiry, and the final commit reads the lease and refuses a replay whose
 *   assignment a renewal took up.
 * - High 2: the final commit checks the run's current attempt and lease id in its transaction,
 *   so an attempt canceled during setup is handed back, never handed out.
 * - High 3: cleanup never holds capacity: a stalled adapter's revocation leaves the pool's slot
 *   free, and the sweep retries what it leaves owed.
 * - High 4 and medium 1: the broker's renewal says what it did; `no_token` passes, and a
 *   `renewed` deadline counts in the quarter-TTL minimum, to the millisecond.
 * - High 5: every access operation runs under writer authority, its lease-scoped id recorded
 *   first, so the node that may write the store reconciles it; a late answer re-checks then.
 * - Medium 2: a release the log refuses stops the cleanup.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { createRunRegistry } from "../../broker/src/runs.ts";
import { WORKER_ROUTES } from "../src/contract.ts";
import {
  type Coordinator,
  coordinatorFor,
  factoryWith,
  slowAnswers,
  tick,
  type Worker,
  workerFor,
} from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

/** A team coordinator's identity, which binds a store started in solo mode. */
const TEAM = { coordinator: "mini", key: "test-key-mini" };

/** The dispatcher's timers fire (renewals, deadlines, bounded waits), and what they start runs. */
async function renewals(c: Coordinator) {
  c.leaseTimers.fire();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
}

/** Waits (on real time, briefly) until `done` holds. */
async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 500; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("timed out waiting");
}

async function setup(options: Parameters<typeof coordinatorFor>[0] = {}) {
  const c = await coordinatorFor(options);
  const alice = workerFor(c, "alice-mbp");
  await alice.hello();
  const runId = await c.submit();
  return { c, alice, runId };
}

/** The lease granted for the run, and its record. */
async function granted(c: Coordinator, runId: string) {
  const events = ofType(await c.t.events(runId), "lease.granted");
  const leaseId = (events.at(-1)?.payload as { leaseId: string } | undefined)?.leaseId ?? "";
  return { leaseId, record: await c.t.scheduler.workers.lease(leaseId) };
}

async function claimed(w: Worker, id: string) {
  const r = await w.claim(id);
  if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
}

describe("a replayed claim never shortens a renewed lease (R1f high 1)", () => {
  it("refuses a duplicate claim whose lease a heartbeat renewed meanwhile, and keeps the heartbeat's expiry", async () => {
    const { c, alice, runId } = await setup();
    const start = c.clock.now;
    // The claim is granted, and its answer lost on the way back.
    alice.link.loseOn(WORKER_ROUTES.claim);
    expect((await alice.claim("c-1")).ok).toBe(false);
    const { record } = await granted(c, runId);
    if (!record) throw new Error("no lease record");
    const fence = record.fence;
    // A duplicate of the claim starts at 19 s; while it checks the grant, at 20 s, the worker's
    // heartbeat renews the lease to 80 s.
    c.clock.now = start + 19_000;
    let heartbeat: Awaited<ReturnType<Worker["service"]["renew"]>> | undefined;
    c.hooks.checking = async () => {
      c.clock.now = start + 20_000;
      heartbeat = await alice.service.renew("alice-mbp", fence);
    };
    const duplicate = await alice.claim("c-1");
    expect(heartbeat).toMatchObject({ ok: true, value: { expiresAt: start + 80_000 } });
    // The duplicate is refused: a renewal took its assignment up. Nothing is handed back.
    expect(duplicate).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(await c.t.engine.core.leases.confirm(fence)).toMatchObject({
      ok: true,
      lease: { expires: start + 80_000 },
    });
    const after = await c.t.scheduler.workers.lease(record.leaseId);
    expect(after?.closed).toBeUndefined();
    expect(c.git.works(after?.git?.sessionId ?? "")).toBe(true);
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
  });
});

describe("a canceled run gets no assignment (R1f high 2)", () => {
  it("hands back an attempt canceled while its data-plane grant was installed", async () => {
    const { c, alice, runId } = await setup();
    const requester = (await c.t.view(runId)).workItem.requester;
    c.hooks.installing = async () => {
      expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    };
    const r = await alice.claim("c-1");
    expect(r).toMatchObject({ ok: false, error: { code: "stale_fence", reason: "canceled" } });
    expect(JSON.stringify(r)).not.toContain("test-secret");
    expect((await c.t.view(runId)).status).toBe("canceled");
    const { leaseId, record } = await granted(c, runId);
    if (!record) throw new Error("no lease record");
    expect(record.closed?.why).toBe("canceled");
    expect(record.unrevoked).toBeUndefined();
    // Every grant went, and core's lease was released.
    expect(c.git.works(record.git?.sessionId ?? "")).toBe(false);
    expect(c.models.valid(`mt:${leaseId}`)).toBe(false);
    expect(c.plane.grant(`dp:${leaseId}`)?.revoked).toBe(true);
    expect(c.broker.revoked).toContainEqual([runId, leaseId]);
    expect((await c.t.engine.core.leases.confirm(record.fence)).ok).toBe(false);
  });
});

describe("cleanup never holds capacity (R1f high 3)", () => {
  it("frees a one-slot pool while a handed-back lease's git close is stalled, and the sweep retries it", async () => {
    const factory = await factoryWith({
      local: { providers: [{ type: "docker", isolation: "container" }], max_concurrent_runs: 1 },
    });
    const c = await coordinatorFor({ factory, ttlMs: 6_000 });
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    await alice.hello();
    await bob.hello();
    const first = await c.submit();
    const second = await c.submit();
    let closes = 0;
    const stall = Promise.withResolvers<void>();
    // The install answers after the handover's deadline, and the session's close then stalls.
    c.hooks.installing = () => {
      c.mono.now += 3_001;
      c.hooks.closing = () => {
        closes += 1;
        return stall.promise;
      };
    };
    let answer: unknown;
    const claim = alice.claim("c-a").then((r) => {
      answer = r;
    });
    await until(() => closes === 1);
    // The handback is recorded, the record closed and the slot free while the close stalls.
    expect(ofType(await c.t.events(first), "lease.released")).toHaveLength(1);
    const { leaseId, record } = await granted(c, first);
    const lease = () => c.t.scheduler.workers.lease(leaseId);
    expect(record?.closed?.why).toBe("released");
    expect(record?.unrevoked).toEqual(["git"]);
    const b = await claimed(bob, "c-b");
    expect([first, second]).toContain(b.request.runId);
    // The claim waits at most one heartbeat for its adapters.
    expect(answer).toBeUndefined();
    await renewals(c);
    await claim;
    expect(answer).toMatchObject({ ok: false, error: { code: "unavailable" } });
    // The sweep doesn't ask again while the close is in flight...
    await tick(c, 2);
    expect(closes).toBe(1);
    // ...and retries it once that close has failed.
    const errors = c.errors.length;
    stall.reject(new Error("factory-net didn't answer"));
    await until(() => c.errors.length > errors);
    expect((await lease())?.unrevoked).toEqual(["git"]);
    expect(c.git.session(record?.git?.sessionId ?? "")?.closed).toBe(false);
    await tick(c, 1);
    expect((await lease())?.unrevoked).toBeUndefined();
    expect(c.git.session(record?.git?.sessionId ?? "")?.closed).toBe(true);
  });
});

describe("the broker's renewal, counted (R1f high 4, medium 1)", () => {
  it("hands over a lease the broker's registry holds no token for, after 60 s of preparation", async () => {
    const preparation = Promise.withResolvers<void>();
    let preparing = false;
    const { c, alice, runId } = await setup({
      ttlMs: 60_000,
      preparing: () => {
        preparing = true;
        return preparation.promise;
      },
    });
    const registry = createRunRegistry();
    c.broker.answer = (run, lease, expiresAt) =>
      registry.renewLease(run, lease, expiresAt, Math.floor(c.clock.now / 1000));
    const claim = alice.claim("c-1");
    await until(() => preparing);
    for (let i = 0; i < 3; i++) {
      c.clock.now += 20_000;
      c.mono.now += 20_000;
      await renewals(c);
    }
    preparation.resolve();
    expect(await claim).toMatchObject({
      ok: true,
      value: { lease: { remainingMs: 60_000 }, request: { runId } },
    });
    expect(c.broker.renewed.length).toBeGreaterThan(0);
  });

  it("counts a registered broker deadline in the time left, to the millisecond", async () => {
    const { c, alice } = await setup({ ttlMs: 6_000 });
    // 300 ms into a second: the lease runs to …6.3 s, the broker's deadline (whole seconds) to …6 s.
    c.clock.now += 300;
    c.broker.answer = (_run, _lease, expiresAt) => ({ status: "renewed", expiresAt });
    const a = await claimed(alice, "c-1");
    expect(a.lease.expiresAt - c.clock.now).toBe(6_000);
    expect(a.lease.remainingMs).toBe(5_700);
  });

  it("refuses an assignment whose broker deadline leaves less than a quarter of the TTL", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 1_000 });
    // The lease has 1,000 ms; the broker's deadline, the lease's in whole seconds, 199 ms.
    c.clock.now += 801;
    c.broker.answer = (_run, _lease, expiresAt) => ({ status: "renewed", expiresAt });
    const r = await alice.claim("c-1");
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(r)).toContain("Only 199 ms");
    expect((await granted(c, runId)).record?.closed?.why).toBe("released");
  });

  it("refuses an assignment whose broker lease has ended", async () => {
    const { c, alice, runId } = await setup();
    c.broker.answer = () => ({ status: "ended" });
    const r = await alice.claim("c-1");
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(r)).toContain("broker's lease has ended");
    expect((await granted(c, runId)).record?.closed?.why).toBe("failed");
  });
});

describe("access operations under writer authority (R1f high 5)", () => {
  it("installs no data-plane grant after a mint that answered once the store was bound to another coordinator", async () => {
    const { c, alice, runId } = await setup();
    c.hooks.minting = async () => {
      await c.rival({ identity: TEAM });
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "not_coordinator" },
    });
    expect(c.plane.grants()).toEqual([]);
    const { leaseId, record } = await granted(c, runId);
    // The token's id was recorded, under authority, before the mint: the writer can revoke it.
    expect(record?.model).toEqual({ id: `mt:${leaseId}` });
    expect(record?.dataPlane).toBeUndefined();
  });

  it("lets the node that may write the store revoke a token minted after a takeover", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000 });
    const stall = Promise.withResolvers<void>();
    c.hooks.minting = () => stall.promise;
    let answer: unknown;
    const claim = alice.claim("c-1").then((r) => {
      answer = r;
    });
    await until(() => !("minting" in c.hooks));
    // Another coordinator binds the store while the mint is in flight; the next renewal finds it.
    const rival = await c.rival({ identity: TEAM });
    await renewals(c);
    await claim;
    expect(answer).toMatchObject({ ok: false, error: { code: "not_coordinator" } });
    // The mint lands: this node may write no more, so it touches nothing.
    stall.resolve();
    const { leaseId } = await granted(c, runId);
    const token = `mt:${leaseId}`;
    await until(() => c.models.token(token) !== undefined);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
    expect(c.models.token(token)?.revoked).toBe(false);
    // Once the lease runs out, the writer's sweep revokes it by the id the record names.
    c.clock.now += 7_000;
    await rival.scheduler.workers.sweep();
    expect(c.models.token(token)?.revoked).toBe(true);
  });

  it("re-checks authority when a grant arrives after its handover's deadline, not the reason it ended", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000 });
    const stall = Promise.withResolvers<void>();
    c.hooks.installing = () => stall.promise;
    let answer: unknown;
    const claim = alice.claim("c-1").then((r) => {
      answer = r;
    });
    await until(() => !("installing" in c.hooks));
    // The deadline passes: the attempt is handed back while the install is in flight.
    c.mono.now += 3_001;
    await renewals(c);
    await claim;
    expect(answer).toMatchObject({ ok: false, error: { code: "unavailable" } });
    // Then another coordinator binds the store, and the install lands: this node revokes nothing.
    await c.rival({ identity: TEAM });
    stall.resolve();
    const { leaseId } = await granted(c, runId);
    const id = `dp:${leaseId}`;
    await until(() => c.plane.grant(id) !== undefined);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
    expect(c.plane.grant(id)?.revoked).toBe(false);
  });
});

describe("a release the log refuses (R1f medium 2)", () => {
  it("stops the cleanup when the log answers clock-ahead, and passes the refusal on", async () => {
    const { store, hook } = slowAnswers();
    const { c, alice, runId } = await setup({ ttlMs: 1_000, store, core: { identity: TEAM } });
    // Once the access is opened, the log's clock runs ahead of the coordinator's, and the final
    // commit's answer comes after the handover's deadline: the attempt is to be handed back.
    c.hooks.installing = async () => {
      const ahead = `${String(c.clock.now + 400_000).padStart(16, "0")}-0000000000-mini`;
      await store.transaction((tx) => tx.put("clock", "hlc", ahead));
      hook.skip = 1;
      hook.after = () => {
        c.mono.now += 600;
      };
    };
    const r = await alice.claim("c-1");
    expect(hook.after).toBeUndefined();
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(r)).toContain("clock-ahead");
    // Nothing was cleaned up: no release recorded, the lease and its access as they were.
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    expect((await c.t.view(runId)).current).toMatchObject({ phase: "leased" });
    const { leaseId, record } = await granted(c, runId);
    if (!record) throw new Error("no lease record");
    expect(record.closed).toBeUndefined();
    expect((await c.t.engine.core.leases.confirm(record.fence)).ok).toBe(true);
    expect(c.git.works(record.git?.sessionId ?? "")).toBe(true);
    expect(c.models.valid(`mt:${leaseId}`)).toBe(true);
    expect(c.broker.revoked).toEqual([]);
  });
});
