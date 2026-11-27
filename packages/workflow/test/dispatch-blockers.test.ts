/**
 * The dispatcher's P2-20 blockers (P2-F28; docs/phase-2/plan.md, "Integration notes"), each on a
 * remote worker's lease with fake access, with the coordinator's clocks and timers driven by the
 * test:
 *
 * - 1: a replayed claim's cleanup never hands back a lease a heartbeat took up; the `renewed`
 *   marker is written with the renewal, and the cleanup checks it in its own transaction.
 * - 3: a restart during a live lease's close never loses its git head.
 * - 4 (caller's half): a `close` that rejects stays owed, and the sweep retries it.
 * - 5 (caller's half): sessions open as `gs:<leaseId>`, so one whose open answer was lost is
 *   closed by that id.
 * - 7: a stalled freeze holds neither the release caller nor the sweep.
 * - 8: a grant that lands after a refused release (`clock-ahead`) is revoked only with the lease.
 * - Renewal never moves a lease past its attempt's hard cap.
 * - Push evidence past 256 records is refused, never truncated silently.
 *
 * And review P2-R2a's (P2-F38):
 * - H5: a close interrupted after the freeze, after its evidence was kept, after its head was
 *   written or after core's lease was released, with factory-net's session gone on restart, takes
 *   the head from the evidence it kept, exactly once; evidence cut short never gives one.
 * - H7: core enforces the hard cap in the transaction that renews or confirms the fence, so a
 *   slow store or a TTL longer than the attempt can't move the lease, its renewal's answer or
 *   report admission past it.
 * - M1: a sweep waits one heartbeat in all, however many of its closes stall.
 *
 * And re-check P2-R2d's N7 (P2-F44): a fractional-hour stage limit gives a whole-millisecond cap,
 * rounded down, through claim, renewal and expiry.
 */
import { describe, expect, it } from "vitest";
import { gitSessionIdOf, PUSH_RECORDS } from "../src/index.ts";
import { gate, FACTORY_NET_RECORDS as LIMIT } from "./dispatch-fakes.ts";
import {
  type Coordinator,
  coordinatorFor,
  ofType,
  settle,
  TEAM,
  within,
} from "./dispatch-harness.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");

/** Core's lease row for a run's stream, as stored. */
async function leaseRow(c: Coordinator, stream: string) {
  const raw = await c.t.store.transaction((tx) => tx.get("lease", stream));
  return JSON.parse(raw ?? "{}") as { expires: number; until?: number };
}

/** Waits (on real time, briefly) until `done` holds. */
async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 2_000; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("timed out waiting");
}

async function setup(options: Parameters<typeof coordinatorFor>[0] = {}) {
  const c = await coordinatorFor(options);
  const alice = c.worker("alice-mbp");
  const bob = c.worker("bob-mbp");
  await alice.hello();
  await bob.hello();
  const runId = await c.submit();
  return { c, alice, bob, runId };
}

/** The dispatcher's bounded waits are let through, a heartbeat at a time, until `work` settles. */
async function heartbeats(c: Coordinator, work: Promise<unknown>, beats = 5) {
  for (let i = 0; i < beats; i++) {
    await settle();
    if ((await within(work, 5)) === "done") return "done";
    c.leaseTimers.fire();
  }
  return within(work, 2_000);
}

describe("a replayed claim and a heartbeat (P2-20 blocker 1)", () => {
  it("hands nothing back when the replay times out while the worker renews", async () => {
    const { c, alice, bob, runId } = await setup({ ttlMs: 6_000 });
    // The claim is granted, and its answer reaches the worker only after it retried.
    const first = await alice.assigned("c-1");
    // The retry's grant check is slow: its handover deadline passes, and meanwhile the worker,
    // which had the first answer after all, renews.
    let heartbeat: Awaited<ReturnType<typeof alice.renew>> | undefined;
    c.hooks.checking = async () => {
      c.mono.now += 5_000;
      heartbeat = await alice.renew(first.lease.fence);
    };
    const replay = await alice.claim("c-1");
    expect(heartbeat).toMatchObject({ ok: true });
    expect(replay).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    // Nothing was handed back: no release, the lease and its access as they were.
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    const { record } = await c.granted(runId);
    expect(record.closed).toBeUndefined();
    expect(record.handingBack).toBeUndefined();
    expect((await c.t.engine.core.leases.confirm(record.fence)).ok).toBe(true);
    expect(c.git.works(record.git?.sessionId ?? "")).toBe(true);
    // No one else is given the attempt, and the worker goes on renewing it.
    expect(await bob.claim("b-1")).toMatchObject({ ok: true, value: null });
    expect(await alice.renew(first.lease.fence)).toMatchObject({ ok: true });
  });

  it("records the first heartbeat's marker in its renewal's transaction, so a racing replay sees it", async () => {
    const { c, alice, bob, runId } = await setup();
    const first = await alice.assigned("c-1");
    // The worker's first heartbeat commits; before it answers, the claim's retry finds the
    // worker's grant gone, which would hand the attempt back if the assignment were unclaimed.
    let replay: Awaited<ReturnType<typeof alice.claim>> | undefined;
    c.hooked.afterLease("alice-mbp", async () => {
      c.directory.delete("alice-mbp");
      replay = await alice.claim("c-1");
      c.directory.set("alice-mbp", alice.grant);
    });
    const heartbeat = await alice.renew(first.lease.fence);
    expect(replay).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(heartbeat).toMatchObject({ ok: true });
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    expect((await c.granted(runId)).record.closed).toBeUndefined();
    expect(await bob.claim("b-1")).toMatchObject({ ok: true, value: null });
  });

  it("hands nothing back for a claim retried across a restart while the worker renews", async () => {
    const { c, alice, bob, runId } = await setup();
    const first = await alice.assigned("c-1");
    await c.restart();
    await alice.hello();
    await bob.hello();
    // The worker had its answer before the restart, and renews; the retried claim (whose answer
    // this process never had) lands right after the renewal committed.
    let retried: Awaited<ReturnType<typeof alice.claim>> | undefined;
    c.hooked.afterLease("alice-mbp", async () => {
      retried = await alice.claim("c-1");
    });
    const heartbeat = await alice.renew(first.lease.fence);
    expect(retried).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(heartbeat).toMatchObject({ ok: true });
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    expect(await bob.claim("b-1")).toMatchObject({ ok: true, value: null });
  });

  it("still hands back an unclaimed lease, and no heartbeat takes it up after", async () => {
    const { c, alice, runId } = await setup();
    const first = await alice.assigned("c-1");
    // The worker never got the first answer; its retry finds its grant gone.
    c.directory.delete("alice-mbp");
    expect(await alice.claim("c-1")).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(1);
    const { record } = await c.granted(runId);
    expect(record.closed?.why).toBe("released");
    expect(record.handingBack).toBeDefined();
    c.directory.set("alice-mbp", alice.grant);
    expect(await alice.renew(first.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "released" },
    });
  });
});

describe("a live lease's close and its head (P2-20 blockers 3 and 7)", () => {
  it("takes the head after a restart during the close, under the live fence, before git goes", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    expect(c.git.push(session, ref, sha(1))).toMatchObject({ value: { accepted: true } });
    // The worker hands the attempt back, and the coordinator stops while it freezes the session.
    const stalled = gate();
    c.git.hooks.freezing = () => stalled.opened;
    void alice.release(a.lease.fence);
    await until(async () => (await c.dispatcher.lease(a.lease.leaseId))?.closed !== undefined);
    // A new process on the same store: its sweep takes the head, releases core's lease, and only
    // then closes the session.
    await c.restart();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toMatchObject({
      sha: sha(1),
      leaseId: a.lease.leaseId,
      sessionId: session,
    });
    const after = await c.dispatcher.lease(a.lease.leaseId);
    expect(after?.closing).toBeUndefined();
    expect(after?.unrevoked).toBeUndefined();
    expect(c.git.works(session)).toBe(false);
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(false);
    // The old process's freeze answers at last: it changes nothing.
    stalled.open();
    await settle();
    expect((await c.dispatcher.acceptedHead(runId, ref))?.sha).toBe(sha(1));
  });

  it("takes no head from a close resumed after its lease ran out, and still closes the session", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    c.git.push(session, ref, sha(1));
    c.git.hooks.freezing = () => new Promise(() => {});
    void alice.release(a.lease.fence);
    await until(async () => (await c.dispatcher.lease(a.lease.leaseId))?.closed !== undefined);
    // Down past the TTL: a push under an ended lease never becomes a head.
    c.clock.now += 61_000;
    await c.restart();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toBeUndefined();
    expect(c.git.closes).toContain(session);
    expect(c.git.session(session)?.closed).toBe(true);
  });

  it("answers a hand-back within a heartbeat while the freeze stalls, and finishes when it answers", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    c.git.push(session, ref, sha(2));
    const stalled = gate();
    c.git.hooks.freezing = () => stalled.opened;
    const releasing = alice.release(a.lease.fence);
    expect(await heartbeats(c, releasing)).toBe("done");
    expect(await releasing).toMatchObject({ ok: true, value: { leaseId: a.lease.leaseId } });
    // The head is still owed: core's lease is held for it, and the session with it.
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toEqual({ release: true });
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(true);
    expect(c.git.works(session)).toBe(true);
    // The freeze answers: the head is taken, then core's lease released, then the session closed.
    stalled.open();
    await settle();
    expect((await c.dispatcher.acceptedHead(runId, ref))?.sha).toBe(sha(2));
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(false);
    expect(c.git.works(session)).toBe(false);
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toBeUndefined();
  });

  it("lets the sweep through a canceled lease's stalled freeze, and drops the head once the lease ends", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    c.git.push(session, ref, sha(3));
    const requester = (await c.t.view(runId)).workItem.requester;
    expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    const stalled = gate();
    c.git.hooks.freezing = () => stalled.opened;
    // The worker stopped renewing; the sweep closes the canceled lease, and isn't held by it.
    const swept = c.dispatcher.sweep();
    expect(await heartbeats(c, swept)).toBe("done");
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closed?.why).toBe("canceled");
    // The lease runs out with the freeze still stalled: the next sweep goes on without the head.
    c.clock.now += 61_000;
    expect(await heartbeats(c, c.dispatcher.sweep())).toBe("done");
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toBeUndefined();
    expect(c.git.session(session)?.closed).toBe(true);
    stalled.open();
    await settle();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
  });

  it("waits one heartbeat in all for a sweep whose close's freeze never answers (P2-F38, M1)", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    c.git.push(session, ref, sha(5));
    const requester = (await c.t.view(runId)).workItem.requester;
    expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    c.git.hooks.freezing = () => new Promise(() => {});
    expect(c.leaseTimers.pending()).toBe(0);
    const swept = c.dispatcher.sweep();
    // The sweep closes the canceled lease and retries what is owed: one wait for all of it.
    await until(() => c.leaseTimers.pending() > 0);
    c.leaseTimers.fire();
    expect(await within(swept, 1_000)).toBe("done");
    // What the stalled freeze holds up stays owed: the head, core's lease, then the session.
    const owed = await c.dispatcher.lease(a.lease.leaseId);
    expect(owed?.closed?.why).toBe("canceled");
    expect(owed?.closing).toEqual({ release: true });
    expect(owed?.unrevoked).toContain("git");
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(true);
    expect(c.git.works(session)).toBe(true);
  });
});

describe("a live lease's close interrupted, with its session gone on restart (P2-F38, H5)", () => {
  type Point = "frozen" | "kept" | "head" | "released";
  /** Each place the old process stops: just after the transaction that made this write. */
  const stopsAfter = (point: Point, leaseId: string, stream: string) => {
    const access = `access:${leaseId}`;
    return (bucket: string, key: string, value: string) => {
      if (bucket !== "lease") return false;
      const v = JSON.parse(value) as {
        git?: { frozen?: boolean };
        snapshot?: unknown;
        expires?: number;
        holder?: string;
      };
      switch (point) {
        case "frozen":
          return key === access && v.git?.frozen === true;
        case "kept":
          return key === access && v.snapshot !== undefined;
        case "head":
          return key.startsWith("head:");
        case "released":
          return key === stream && v.holder === "alice-mbp" && v.expires === 0;
      }
    };
  };

  for (const point of ["frozen", "kept", "head", "released"] as const)
    it(`keeps the head the close's evidence holds when it stops after ${point === "kept" ? "its evidence was kept" : point === "frozen" ? "the freeze" : point === "head" ? "the head was written" : "core's lease was released"}`, async () => {
      const { c, alice, runId } = await setup();
      const a = await alice.assigned("c-1");
      const ref = a.request.pushRef ?? "";
      const session = a.access.git?.id ?? "";
      expect(c.git.push(session, ref, sha(7))).toMatchObject({ value: { accepted: true } });
      let stopped = false;
      c.hooked.afterWrite(stopsAfter(point, a.lease.leaseId, a.lease.fence.stream), async () => {
        stopped = true;
        await new Promise(() => {});
      });
      void alice.release(a.lease.fence);
      await until(() => stopped);
      // factory-net restarted too: the session and its records are gone.
      c.git.remove(session);
      await c.restart();
      const heads = c.hooked.writes.filter((key) => key.startsWith("head:"));
      if (point === "frozen") {
        // Nothing of the evidence was kept before the stop, and nothing is left to read.
        expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
        expect(heads).toHaveLength(0);
      } else {
        expect(await c.dispatcher.acceptedHead(runId, ref)).toMatchObject({
          sha: sha(7),
          leaseId: a.lease.leaseId,
          sessionId: session,
        });
        // Written once: the close resumed after it doesn't take it again.
        expect(heads).toHaveLength(1);
      }
      const after = await c.dispatcher.lease(a.lease.leaseId);
      expect(after?.closing).toBeUndefined();
      expect(after?.unrevoked).toBeUndefined();
      expect(c.git.closes).toContain(session);
      expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(false);
    });

  it("never takes a head from kept evidence that stops at the record limit", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    for (let i = 0; i < LIMIT; i++) c.git.push(session, ref, sha(i + 1));
    expect(c.git.push(session, ref, sha(999))).toMatchObject({
      value: { accepted: false, reason: "record_limit" },
    });
    let stopped = false;
    c.hooked.afterWrite(stopsAfter("kept", a.lease.leaseId, a.lease.fence.stream), async () => {
      stopped = true;
      await new Promise(() => {});
    });
    void alice.release(a.lease.fence);
    await until(() => stopped);
    expect((await c.dispatcher.lease(a.lease.leaseId))?.snapshot?.pushes.at(-1)?.reason).toMatch(
      /^record_limit/,
    );
    c.git.remove(session);
    await c.restart();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    expect(c.hooked.writes.filter((key) => key.startsWith("head:"))).toHaveLength(0);
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toBeUndefined();
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(false);
  });
});

describe("a git close that rejects (P2-20 blocker 4, the caller's half)", () => {
  it("keeps the session's revocation owed after an accepted report, and the sweep retries it", async () => {
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const session = a.access.git?.id ?? "";
    c.git.push(session, a.request.pushRef ?? "", sha(4));
    c.git.failCloses(1);
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(4)))).toMatchObject({
      ok: true,
      value: { duplicate: false },
    });
    const owed = await c.dispatcher.lease(a.lease.leaseId);
    expect(owed?.unrevoked).toEqual(["git"]);
    expect(c.git.works(session)).toBe(true);
    await c.sweep();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.unrevoked).toBeUndefined();
    expect(c.git.works(session)).toBe(false);
    expect(c.git.closes.filter((id) => id === session)).toHaveLength(2);
    expect((await c.t.view(runId)).current.kind).not.toBe("agent");
  });

  it("keeps it owed across a restart while the proxy keeps refusing", async () => {
    const { c, alice } = await setup();
    const a = await alice.assigned("c-1");
    const session = a.access.git?.id ?? "";
    c.git.failCloses(2);
    expect(await alice.release(a.lease.fence)).toMatchObject({ ok: true });
    expect((await c.dispatcher.lease(a.lease.leaseId))?.unrevoked).toEqual(["git"]);
    await c.restart();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.unrevoked).toEqual(["git"]);
    await c.sweep();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.unrevoked).toBeUndefined();
    expect(c.git.works(session)).toBe(false);
  });
});

describe("git session ids chosen by the dispatcher (P2-20 blocker 5, the caller's half)", () => {
  it("opens every session as gs:<leaseId>, recorded before the open answers", async () => {
    const { c, alice, runId } = await setup();
    let recorded: string | undefined;
    c.git.hooks.opening = async () => {
      recorded = (await c.granted(runId)).record.git?.sessionId;
    };
    const a = await alice.assigned("c-1");
    expect(c.git.opened.map((r) => r.id)).toEqual([`gs:${a.lease.leaseId}`]);
    expect(recorded).toBe(`gs:${a.lease.leaseId}`);
    expect(a.access.git?.id).toBe(`gs:${a.lease.leaseId}`);
  });

  it("keeps a lease id the contract's grammar can't hold within it, by its SHA-256", () => {
    expect(gitSessionIdOf("r_1:implement:1:g1e1")).toBe("gs:r_1:implement:1:g1e1");
    const long = `r_${"A".repeat(40)}:${"s".repeat(63)}:12:g1e${"9".repeat(15)}`;
    expect(gitSessionIdOf(long)).toMatch(/^gs:[0-9a-f]{64}$/);
    expect(gitSessionIdOf(long)).toBe(gitSessionIdOf(long));
  });

  it("closes a session whose open answer never came, by its id, when the claim is handed back", async () => {
    const { c, alice, runId } = await setup();
    c.git.hooks.opening = () => new Promise(() => {});
    const claiming = alice.claim("c-1");
    await until(() => c.git.sessions().length === 1);
    // The handover's deadline passes with the open unanswered.
    c.mono.now += 11_000;
    expect(await heartbeats(c, claiming)).toBe("done");
    expect(await claiming).toMatchObject({ ok: false, error: { code: "unavailable" } });
    const { leaseId } = await c.granted(runId);
    expect(c.git.sessions().map((s) => s.id)).toEqual([`gs:${leaseId}`]);
    expect(c.git.session(`gs:${leaseId}`)?.closed).toBe(true);
  });

  it("closes a session whose open answer was lost to a restart, once the lease runs out", async () => {
    const { c, alice, runId } = await setup();
    c.git.hooks.opening = () => new Promise(() => {});
    void alice.claim("c-1");
    await until(() => c.git.sessions().length === 1);
    await c.restart();
    const opened = c.git.sessions()[0];
    expect(opened?.closed).toBe(false);
    c.clock.now += 61_000;
    await c.sweep();
    const { leaseId } = await c.granted(runId);
    expect(opened?.id).toBe(`gs:${leaseId}`);
    expect(opened?.closed).toBe(true);
  });
});

describe("a grant that lands after a refused release (P2-20 blocker 8)", () => {
  it("is noted, not revoked, while the release the log refused leaves the lease standing", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000, core: { identity: TEAM } });
    const late = gate();
    c.plane.hooks.installing = async () => {
      // The log's clock runs ahead of the coordinator's, and the install answers after the
      // handover's deadline: the hand-back's release is refused.
      const ahead = `${String(c.clock.now + 400_000).padStart(16, "0")}-0000000000-mini`;
      await c.t.store.transaction((tx) => tx.put("clock", "hlc", ahead));
      await late.opened;
    };
    const claiming = alice.claim("c-1");
    await until(() => c.plane.hooks.installing === undefined);
    c.mono.now += 4_000;
    expect(await heartbeats(c, claiming)).toBe("done");
    const r = await claiming;
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(r)).toContain("clock-ahead");
    // The install lands late. Nothing is revoked: no release was recorded, and the lease stands.
    late.open();
    await settle();
    const { leaseId, record } = await c.granted(runId);
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    expect(record.closed).toBeUndefined();
    expect(record.unrevoked).toBeUndefined();
    expect(record.dataPlane?.grantId).toBe(`dp:${leaseId}`);
    expect(c.plane.grant(`dp:${leaseId}`)?.revoked).toBe(false);
    expect(c.models.valid(`mt:${leaseId}`)).toBe(true);
    // Once the lease runs out, the sweep closes it, and the late grant goes with the others.
    c.clock.now += 7_000;
    await c.sweep();
    expect(c.plane.grant(`dp:${leaseId}`)?.revoked).toBe(true);
    expect(c.models.valid(`mt:${leaseId}`)).toBe(false);
    expect((await c.dispatcher.lease(leaseId))?.closed?.why).toBe("expired");
  });

  it("is revoked on arrival once the release was recorded", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 6_000 });
    const late = gate();
    c.plane.hooks.installing = () => late.opened;
    const claiming = alice.claim("c-1");
    await until(() => c.plane.hooks.installing === undefined);
    c.mono.now += 4_000;
    expect(await heartbeats(c, claiming)).toBe("done");
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(1);
    late.open();
    await settle();
    const { leaseId } = await c.granted(runId);
    expect(c.plane.grant(`dp:${leaseId}`)?.revoked).toBe(true);
  });
});

describe("lease renewal and the hard cap (ADR-0018)", () => {
  it("never moves a lease past its attempt's hard cap, and ends it there", async () => {
    const { c, alice, runId } = await setup({ limits: { max_minutes: 2 } });
    const a = await alice.assigned("c-1");
    const { record } = await c.granted(runId);
    const cap = record.cap;
    expect(cap - c.clock.now).toBe(12 * 60_000);
    // The worker heartbeats every 20 s, each renewal a full TTL, until the last TTL before the cap.
    while (c.clock.now + 20_000 <= cap - 60_000) {
      c.clock.now += 20_000;
      expect(await alice.renew(a.lease.fence)).toMatchObject({
        ok: true,
        value: { ttlMs: 60_000 },
      });
    }
    c.clock.now = cap - 30_000;
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: true,
      value: { expiresAt: cap, ttlMs: 30_000 },
    });
    c.clock.now = cap - 10_000;
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: true,
      value: { expiresAt: cap, ttlMs: 10_000 },
    });
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(true);
    // Every grant stays within the cap too.
    expect(c.git.session(a.access.git?.id ?? "")?.expiresAt).toBeLessThanOrEqual(cap);
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.expiresAt).toBeLessThanOrEqual(cap);
    c.clock.now = cap;
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
  });

  it("ends the lease, its renewal's answer and report admission at the cap however busy the store is (P2-F38, H7)", async () => {
    const { c, alice, runId } = await setup({ limits: { max_minutes: 2 } });
    const a = await alice.assigned("c-1");
    const { record } = await c.granted(runId);
    const cap = record.cap;
    // The worker heartbeats every 20 s up to the cap's last half minute.
    while (c.clock.now + 20_000 <= cap - 30_000) {
      c.clock.now += 20_000;
      expect(await alice.renew(a.lease.fence)).toMatchObject({ ok: true });
    }
    // The store is busy: each transaction runs 13 ms after it was asked for, so the time left
    // that the dispatcher saw is less by the time core renews the lease.
    c.clock.now = cap - 30_000;
    c.hooked.beforeEach(() => {
      c.clock.now += 13;
    });
    const near = await alice.renew(a.lease.fence);
    if (!near.ok) throw new Error(JSON.stringify(near));
    expect(near.value.expiresAt).toBeLessThanOrEqual(cap);
    expect((await leaseRow(c, a.lease.fence.stream)).expires).toBeLessThanOrEqual(cap);
    // Asked for 5 ms before the cap, run after it: the lease is over.
    c.clock.now = cap - 5;
    const late = await alice.renew(a.lease.fence);
    c.hooked.beforeEach(undefined);
    expect(late).toMatchObject({ ok: false, error: { code: "stale_fence", reason: "expired" } });
    expect((await leaseRow(c, a.lease.fence.stream)).expires).toBeLessThanOrEqual(cap);
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
  });

  it("bounds a lease granted for longer than its attempt may run at the attempt's cap (P2-F38, H7)", async () => {
    const { c, alice, runId } = await setup({ ttlMs: 60 * 60_000, limits: { max_minutes: 1 } });
    const a = await alice.assigned("c-1");
    const { record } = await c.granted(runId);
    const cap = record.cap;
    expect(cap - record.grantedAt).toBe(11 * 60_000);
    // The claim's hour is cut to the cap as soon as the cap is known: the stored fence and the
    // assignment end there. It is still handed out: a quarter of the lease's term is left, and
    // the term is the attempt's 11 minutes, not the hour.
    expect(a.lease.expiresAt).toBe(cap);
    expect(a.lease.remainingMs).toBeLessThanOrEqual(cap - c.clock.now);
    expect(await leaseRow(c, a.lease.fence.stream)).toMatchObject({ expires: cap, until: cap });
    c.clock.now = cap - 1_000;
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: true,
      value: { expiresAt: cap, ttlMs: 1_000 },
    });
    // A report sent before the cap whose evidence is read after it is not admitted.
    c.git.hooks.freezing = () => {
      c.clock.now = cap;
    };
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    // At the cap a confirmation says the lease is over.
    expect((await c.t.engine.core.leases.confirm(a.lease.fence)).ok).toBe(false);
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
  });
});

describe("a fractional-hour stage limit (R2d N7)", () => {
  // Valid under the schema; 0.333333 h is 1,199,998.8 ms, which core's lease can't take as a
  // deadline. The cap is the whole millisecond below it, never above.
  for (const [hours, ms] of [
    [0.25, 900_000],
    [0.333333, 1_199_998],
  ] as const) {
    it(`claims, renews and expires a lease with max_hours: ${hours}`, async () => {
      const { c, alice, runId } = await setup({ limits: { max_hours: hours } });
      const a = await alice.assigned("c-1");
      const { leaseId, record } = await c.granted(runId);
      const cap = record.cap;
      expect(Number.isSafeInteger(cap)).toBe(true);
      expect(cap - record.grantedAt).toBe(ms + 600_000);
      expect(cap - record.grantedAt).toBeLessThanOrEqual(hours * 3_600_000 + 600_000);
      expect(await leaseRow(c, a.lease.fence.stream)).toMatchObject({ until: cap });
      // The worker heartbeats every 20 s, each renewal a full TTL, until the last TTL before the cap.
      while (c.clock.now + 20_000 <= cap - 60_000) {
        c.clock.now += 20_000;
        expect(await alice.renew(a.lease.fence)).toMatchObject({
          ok: true,
          value: { ttlMs: 60_000 },
        });
      }
      c.clock.now = cap - 30_000;
      expect(await alice.renew(a.lease.fence)).toMatchObject({
        ok: true,
        value: { expiresAt: cap, ttlMs: 30_000 },
      });
      c.clock.now = cap - 10_000;
      expect(await alice.renew(a.lease.fence)).toMatchObject({
        ok: true,
        value: { expiresAt: cap, ttlMs: 10_000 },
      });
      c.clock.now = cap;
      expect(await alice.renew(a.lease.fence)).toMatchObject({
        ok: false,
        error: { code: "stale_fence" },
      });
      // Past the cap the sweep closes it as expired, and its grants go with it.
      c.clock.now = cap + 1;
      await c.sweep();
      expect((await c.dispatcher.lease(leaseId))?.closed?.why).toBe("expired");
      expect(c.plane.grant(`dp:${leaseId}`)?.revoked).toBe(true);
      expect(c.models.valid(`mt:${leaseId}`)).toBe(false);
    });
  }
});

describe("push evidence past 256 records", () => {
  it("is refused clearly when factory-net stopped keeping records, and served with its marker", async () => {
    // The coordinator keeps as many as factory-net does.
    expect(PUSH_RECORDS).toBe(LIMIT);
    const { c, alice, runId } = await setup();
    const a = await alice.assigned("c-1");
    const session = a.access.git?.id ?? "";
    const ref = a.request.pushRef ?? "";
    for (let i = 0; i < LIMIT; i++)
      expect(c.git.push(session, ref, sha(i + 1))).toMatchObject({ value: { accepted: true } });
    // Past the limit factory-net refuses the push, and only counts it.
    expect(c.git.push(session, ref, sha(999))).toMatchObject({
      value: { accepted: false, reason: "record_limit" },
    });
    const served = await alice.pushes(a.lease.fence);
    if (!served.ok) throw new Error(JSON.stringify(served));
    expect(served.value.pushes).toHaveLength(LIMIT + 1);
    expect(served.value.pushes.at(-1)?.reason).toMatch(/^record_limit/);
    const r = await alice.report(a.lease.fence, alice.change(a.request, sha(LIMIT)));
    expect(r).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect(JSON.stringify(r)).toContain(String(LIMIT));
    // No head is taken from such evidence when the lease is handed back either.
    expect(await alice.release(a.lease.fence)).toMatchObject({ ok: true });
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
  });

  it("cuts a proxy's longer list at 256 with a marker of its own, and refuses a change checked against it", async () => {
    const { c, alice, runId } = await setup({ git: { unbounded: true } });
    const a = await alice.assigned("c-1");
    const session = a.access.git?.id ?? "";
    const ref = a.request.pushRef ?? "";
    for (let i = 0; i < 300; i++) c.git.push(session, ref, sha(i + 1));
    const served = await alice.pushes(a.lease.fence);
    if (!served.ok) throw new Error(JSON.stringify(served));
    expect(served.value.pushes).toHaveLength(LIMIT + 1);
    expect(served.value.pushes.at(-1)).toMatchObject({
      ref: "[omitted]",
      accepted: false,
      reason: expect.stringMatching(/^record_limit: 44 /),
    });
    const r = await alice.report(a.lease.fence, alice.change(a.request, sha(300)));
    expect(r).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    // What the coordinator kept is what it checked: the cut and its marker.
    const kept = (await c.dispatcher.lease(a.lease.leaseId))?.snapshot?.pushes ?? [];
    expect(kept).toHaveLength(LIMIT + 1);
    expect(kept.at(-1)?.reason).toMatch(/^record_limit/);
    expect(await alice.release(a.lease.fence)).toMatchObject({ ok: true });
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
  });
});
