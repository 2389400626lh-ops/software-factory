/**
 * The narrow re-check's findings on dispatch (P2-R1e), across the JSON loopback, with the
 * coordinator's wall and monotonic clocks driven by the test and slow fakes:
 *
 * - A claim's handover is bounded: half the TTL (at most 10 s) from the end of preparation on
 *   the monotonic clock. When it passes, renewals stop, the claim is refused, the lease is handed
 *   back, and every grant is revoked, one that arrives later on its arrival (a stalled model
 *   mint, a delayed data-plane install).
 * - One final commit hands the assignment out: the fence checked under writer authority, with a
 *   quarter of the TTL left by the clock read once it answered (a slow final acknowledgement);
 *   every grant moved with the lease and confirmed (a data-plane grant unusable on arrival), and
 *   the assignment names the expiries confirmed.
 * - Lost authority answers `not_coordinator` and touches nothing: the writer cleans up.
 * - A replayed claim passes the grant, the pool and the final commit as they stand now.
 * - The broker's `failed: 0, pending: 1` with a future `pendingUntil` is kept until then.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import {
  type AgentStageOutcome,
  type AttemptAssignment,
  gitChangeHash,
  memoryStore,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { WORKER_ROUTES } from "../src/contract.ts";
import {
  type Coordinator,
  coordinatorFor,
  shaFor,
  tick,
  type Worker,
  workerFor,
} from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

/** A team coordinator's identity, which binds a store started in solo mode. */
const TEAM = { coordinator: "mini", key: "test-key-mini" };

async function claimed(w: Worker, id: string): Promise<AttemptAssignment> {
  const r = await w.claim(id);
  if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
}

/** The dispatcher's timers fire (renewals, the handover's deadline), and what they start runs. */
async function renewals(c: Coordinator) {
  c.leaseTimers.fire();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
}

/** Time passes for the coordinator, on its wall clock and its monotonic one. */
function pass(c: Coordinator, ms: number) {
  c.clock.now += ms;
  c.mono.now += ms;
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

/** What every grant of the run's lease looks like now, as each fake sees it. */
async function grants(c: Coordinator, runId: string) {
  const { leaseId, record } = await granted(c, runId);
  const session = record?.git?.sessionId ?? "";
  const model = record?.model?.id ?? "";
  return {
    closed: record?.closed?.why,
    unrevoked: record?.unrevoked,
    git: c.git.works(session),
    model: c.models.valid(model),
    plane: c.plane.allows("stable-alice-mbp", session),
    broker: c.broker.revoked.some(([, id]) => id === leaseId),
  };
}

/** Nothing of the lease is live: closed, every grant gone, the broker told. */
const NOTHING_LIVE = { git: false, model: false, plane: false, broker: true };

/**
 * A store whose answer to one transaction that reads or writes core's lease row (a claim, a
 * renewal, a confirmation, a release) is slow: `after` runs once the transaction committed and
 * before its caller hears of it, on the `skip + 1`-th such transaction from when it was set.
 */
function slowAnswers() {
  const inner = memoryStore();
  const hook: { skip: number; after: (() => void) | undefined } = { skip: 0, after: undefined };
  const store: EventStore = {
    close: () => inner.close(),
    async transaction<T>(work: (tx: StoreTransaction) => Promise<T>) {
      let leased = false;
      const out = await inner.transaction((tx) =>
        work({
          ...tx,
          get(bucket, key) {
            if (bucket === "lease" && key.startsWith("run:")) leased = true;
            return tx.get(bucket, key);
          },
          put(bucket, key, value) {
            if (bucket === "lease" && key.startsWith("run:")) leased = true;
            return tx.put(bucket, key, value);
          },
        }),
      );
      if (leased && hook.after) {
        if (hook.skip > 0) hook.skip -= 1;
        else {
          const after = hook.after;
          hook.after = undefined;
          after();
        }
      }
      return out;
    },
  };
  return { store, hook };
}

describe("the final commit (R1d high, R1e)", () => {
  it("refuses, and closes everything, when the final acknowledgement arrives after the lease ran out", async () => {
    const { store, hook } = slowAnswers();
    const { c, alice, runId } = await setup({ ttlMs: 1_000, store });
    // Once the access is opened the handover renews the lease, then commits; the commit's answer
    // takes 1,100 ms on the coordinator's wall clock.
    c.hooks.installing = () => {
      hook.skip = 1;
      hook.after = () => {
        c.clock.now += 1_100;
      };
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "expired" },
    });
    expect(hook.after).toBeUndefined();
    expect(await grants(c, runId)).toEqual({
      closed: "expired",
      unrevoked: undefined,
      ...NOTHING_LIVE,
    });
    // The sweep records the stall, and the attempt is offered again.
    await tick(c, 1);
    expect(ofType(await c.t.events(runId), "lease.expired")).toHaveLength(1);
    expect((await claimed(alice, "c-2")).lease.remainingMs).toBe(1_000);
  });

  it("hands the attempt back when the final acknowledgement arrives after the deadline", async () => {
    const { store, hook } = slowAnswers();
    const { c, alice, runId } = await setup({ ttlMs: 1_000, store });
    // 600 ms on the monotonic clock: past the handover's 500 ms; the wall clock didn't move.
    c.hooks.installing = () => {
      hook.skip = 1;
      hook.after = () => {
        c.mono.now += 600;
      };
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(await grants(c, runId)).toEqual({
      closed: "released",
      unrevoked: undefined,
      ...NOTHING_LIVE,
    });
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(1);
    expect((await claimed(alice, "c-2")).lease.fence.holder).toBe("alice-mbp");
  });
});

describe("request preparation", () => {
  it("renews a 60 s lease during 60 s of preparation and then hands it over", async () => {
    const preparation = Promise.withResolvers<void>();
    let preparing = false;
    const { c, alice, runId } = await setup({
      ttlMs: 60_000,
      preparing: () => {
        preparing = true;
        return preparation.promise;
      },
    });
    const claim = alice.claim("c-1");
    await until(() => preparing);
    expect(await c.plane.grants()).toEqual([]);
    for (let i = 0; i < 3; i++) {
      pass(c, 20_000);
      await renewals(c);
    }
    preparation.resolve();
    expect(await claim).toMatchObject({
      ok: true,
      value: {
        lease: { remainingMs: 60_000, expiresAt: c.clock.now + 60_000 },
        request: { runId },
      },
    });
    expect(ofType(await c.t.events(runId), "lease.expired")).toEqual([]);
  });

  it("refuses a stalled preparation at its own bound and hands the lease back for retry", async () => {
    const preparation = Promise.withResolvers<void>();
    let pending: AbortSignal | undefined;
    const { c, alice, runId } = await setup({
      ttlMs: 60_000,
      requestPrepareMs: 30_000,
      preparing: (signal) => {
        pending ??= signal;
        return preparation.promise;
      },
    });
    const claim = alice.claim("c-1");
    await until(() => pending !== undefined);
    pass(c, 20_000);
    await renewals(c);
    expect(pending?.aborted).toBe(false);
    pass(c, 10_001);
    await renewals(c);
    expect(await claim).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(pending?.aborted).toBe(true);
    expect(c.leaseTimers.pending()).toBe(0);
    expect(c.plane.grants()).toEqual([]);
    const events = await c.t.events(runId);
    expect(ofType(events, "lease.released")).toHaveLength(1);
    expect(ofType(events, "lease.expired")).toEqual([]);
    expect(ofType(events, "stage.completed")).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          error: expect.objectContaining({ code: "request_timeout" }),
        }),
      }),
    );
    preparation.resolve();
    expect((await claimed(alice, "c-2")).request.stage.attempt).toBe(2);
  });
});

describe("a handover's deadline (R1e new high 1)", () => {
  it("refuses a claim whose model mint stalls 24 s on a 6 s lease, leaves nothing live, and revokes the late token", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000 });
    let unstall = () => {};
    const stalled = new Promise<void>((resolve) => {
      unstall = resolve;
    });
    c.hooks.minting = () => stalled;
    let answer: unknown;
    const claim = alice.claim("c-1").then((r) => {
      answer = r;
    });
    await until(() => !("minting" in c.hooks));
    // 24 s pass, a second at a time; the dispatcher's timers fire each second.
    for (let s = 1; s <= 24; s++) {
      pass(c, 1_000);
      await renewals(c);
      // Refused half a TTL after preparation, with the mint still in flight.
      if (s === 3) {
        await claim;
        expect(answer).toMatchObject({ ok: false, error: { code: "unavailable" } });
        // Renewed no more: nothing of the handover is left to fire.
        expect(c.leaseTimers.pending()).toBe(0);
      }
      await tick(c, 1);
    }
    // The lease was handed back, not left to run on: no stall recorded, and it isn't live.
    const events = await c.t.events(runId);
    expect(ofType(events, "lease.released")).toHaveLength(1);
    expect(ofType(events, "lease.expired")).toEqual([]);
    const { record } = await granted(c, runId);
    if (!record) throw new Error("no lease record");
    expect((await c.t.engine.core.leases.renew(record.fence, 6_000)).ok).toBe(false);
    // The token's id is ours, recorded under writer authority before the mint (P2-F27).
    const token = `mt:${record.leaseId}`;
    expect(record.model).toEqual({ id: token });
    expect(c.models.token(token)).toBeUndefined();
    expect(c.git.session(record.git?.sessionId ?? "")?.closed).toBe(true);
    expect(c.plane.grants()).toEqual([]);
    // The mint answers at last: the token it made is revoked on arrival.
    unstall();
    await until(() => c.models.token(token)?.revoked === true);
    const after = await c.t.scheduler.workers.lease(record.leaseId);
    expect(after?.model).toEqual({ id: token });
    expect(after?.unrevoked).toBeUndefined();
    // The attempt is offered again at once.
    expect((await claimed(alice, "c-2")).lease.remainingMs).toBe(6_000);
  });

  it("revokes a data-plane grant whose install lands after the deadline, and owes it to the sweep if that fails", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000 });
    let answered: Promise<unknown> = Promise.resolve();
    c.hooks.installing = async () => {
      pass(c, 2_000);
      await renewals(c);
      pass(c, 2_000);
      await renewals(c);
      // The claim is refused while the install is still in flight.
      await answered;
      // The late grant's first revocation fails.
      c.plane.failRevokes(1);
    };
    answered = alice.claim("c-1");
    expect(await answered).toMatchObject({ ok: false, error: { code: "unavailable" } });
    const { leaseId } = await granted(c, runId);
    const id = `dp:${leaseId}`;
    // The install landed after the handover ended; its revocation failed and is owed.
    await until(async () => (await granted(c, runId)).record?.unrevoked?.length === 1);
    expect((await granted(c, runId)).record?.unrevoked).toEqual(["dataPlane"]);
    expect(c.plane.grant(id)?.revoked).toBe(false);
    // The sweep retries it, by its own adapter.
    await tick(c, 1);
    expect(c.plane.grant(id)?.revoked).toBe(true);
    expect(await grants(c, runId)).toEqual({
      closed: "released",
      unrevoked: undefined,
      ...NOTHING_LIVE,
    });
  });

  it("refuses a delayed install whose grant is unusable when it lands, though the lease was kept", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000 });
    // The install takes 6,100 ms on the wall clock (the lease renewed halfway), 1 s on the
    // monotonic one: it lands past the expiry it was asked for.
    c.hooks.installing = async () => {
      c.clock.now += 3_000;
      c.mono.now += 1_000;
      await renewals(c);
      c.clock.now += 3_100;
    };
    const r = await alice.claim("c-1");
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(r)).toContain("data-plane grant");
    expect(JSON.stringify(r)).not.toContain("test-secret");
    expect(await grants(c, runId)).toEqual({
      closed: "failed",
      unrevoked: undefined,
      ...NOTHING_LIVE,
    });
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(1);
  });

  it("names the expiries every grant was confirmed at, after a delayed install", async () => {
    const { c, alice } = await setup({ ttlMs: 6_000 });
    c.hooks.installing = async () => {
      pass(c, 1_000);
      await renewals(c);
      pass(c, 500);
    };
    const a = await claimed(alice, "c-1");
    expect(a.lease.remainingMs).toBe(6_000);
    expect(a.lease.expiresAt).toBe(c.clock.now + 6_000);
    // The reply's expiries are those the adapters confirmed, none in the past.
    expect(a.access.model?.expiresAt).toBe(a.lease.expiresAt);
    expect(c.models.token(c.models.nth(1))?.expiresAt).toBe(a.lease.expiresAt);
    expect(a.access.git?.expiresAt).toBe(a.lease.expiresAt + 6_000);
    expect(c.git.session(a.access.git?.id ?? "")?.expiresAt).toBe(a.lease.expiresAt + 6_000);
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.expiresAt).toBe(a.lease.expiresAt);
    expect(c.broker.renewed.at(-1)).toEqual([
      a.request.runId,
      a.lease.leaseId,
      Math.floor(a.lease.expiresAt / 1000),
    ]);
  });
});

describe("lost authority during a handover (R1e new high 2)", () => {
  it("answers not_coordinator when the store is bound to another coordinator mid-setup, and revokes nothing", async () => {
    const { c, alice, runId } = await setup();
    let rival: Awaited<ReturnType<Coordinator["rival"]>> | undefined;
    c.hooks.minting = async () => {
      rival = await c.rival({ identity: TEAM });
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "not_coordinator" },
    });
    const { record } = await granted(c, runId);
    if (!record || !rival) throw new Error("no lease record");
    // Nothing revoked or marked: the coordinator that may write the store owns the cleanup.
    expect(record.closed).toBeUndefined();
    expect(c.git.works(record.git?.sessionId ?? "")).toBe(true);
    expect(c.models.valid(c.models.nth(1))).toBe(true);
    expect(c.plane.grants().every((g) => !g.revoked)).toBe(true);
    expect(c.broker.revoked).toEqual([]);
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    expect(c.leaseTimers.pending()).toBe(0);
    // The durable lease is still alice's: the coordinator that may write the store renews it.
    expect((await rival.engine.core.leases.renew(record.fence, 60_000)).ok).toBe(true);
  });

  it("answers a replayed claim not_coordinator once authority is lost, and revokes nothing", async () => {
    const { c, alice, runId } = await setup();
    alice.link.loseOn(WORKER_ROUTES.claim);
    expect((await alice.claim("c-1")).ok).toBe(false);
    await c.rival({ identity: TEAM });
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "not_coordinator" },
    });
    const { record } = await granted(c, runId);
    expect(record?.closed).toBeUndefined();
    expect(c.git.works(record?.git?.sessionId ?? "")).toBe(true);
    expect(c.models.valid(c.models.nth(1))).toBe(true);
    expect(c.broker.revoked).toEqual([]);
  });
});

describe("a replayed claim (R1a-H8, R1e)", () => {
  it("is refused, and its attempt handed back, once its pool left the worker's grant", async () => {
    const { c, alice, runId } = await setup();
    // The claim is granted and its answer lost on the way back.
    alice.link.loseOn(WORKER_ROUTES.claim);
    expect((await alice.claim("c-1")).ok).toBe(false);
    // The directory moves alice to another pool; her retry carries the same claim id.
    alice.identity.pools = ["gpu"];
    const r = await alice.claim("c-1");
    expect(r).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(JSON.stringify(r)).not.toContain("test-secret");
    expect(await grants(c, runId)).toEqual({
      closed: "released",
      unrevoked: undefined,
      ...NOTHING_LIVE,
    });
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(1);
    // With the pool back in her grant, the attempt is offered again.
    alice.identity.pools = ["local"];
    expect((await claimed(alice, "c-2")).lease.fence.holder).toBe("alice-mbp");
  });

  it("is refused once the worker holds no grant at all, and its lease is closed when it runs out", async () => {
    const { c, alice, runId } = await setup();
    alice.link.loseOn(WORKER_ROUTES.claim);
    expect((await alice.claim("c-1")).ok).toBe(false);
    // The routes refuse every call of a worker with no grant, before the dispatcher sees it.
    alice.identity.roles = [];
    const r = await alice.claim("c-1");
    expect(r).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(JSON.stringify(r)).not.toContain("test-secret");
    c.clock.now += 61_000;
    await tick(c, 1);
    expect(await grants(c, runId)).toEqual({
      closed: "expired",
      unrevoked: undefined,
      ...NOTHING_LIVE,
    });
  });
});

describe("a broker revocation that leaves tokens to lapse (R1a-H7, R1e)", () => {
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

  it("keeps an expiry-only entry for `failed: 0, pending: 1` until its `pendingUntil`, asking no more", async () => {
    const { c, alice } = await setup();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    const lapse = Math.floor((c.clock.now + 2 * 3_600_000) / 1000);
    c.broker.expiring = 1;
    c.broker.pendingUntil = lapse;
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    const lease = () => c.t.scheduler.workers.lease(a.lease.leaseId);
    expect((await lease())?.lapsing).toEqual({ broker: lapse * 1000 });
    expect((await lease())?.unrevoked).toBeUndefined();
    // Until then it is kept, and the broker isn't asked again: nothing it could revoke is left.
    const asked = c.broker.revoked.length;
    c.clock.now = lapse * 1000 - 60_000;
    await tick(c, 2);
    expect((await lease())?.lapsing).toEqual({ broker: lapse * 1000 });
    expect(c.broker.revoked.length).toBe(asked);
    // At its time it goes.
    c.clock.now = lapse * 1000;
    await tick(c, 1);
    expect((await lease())?.lapsing).toBeUndefined();
    expect(c.broker.revoked.length).toBe(asked);
  });

  it("keeps no entry when the tokens left have already lapsed", async () => {
    const { c, alice } = await setup();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    c.broker.expiring = 1;
    c.broker.pendingUntil = Math.floor(c.clock.now / 1000) - 1;
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    const rec = await c.t.scheduler.workers.lease(a.lease.leaseId);
    expect(rec?.lapsing).toBeUndefined();
    expect(rec?.unrevoked).toBeUndefined();
  });
});
