/**
 * The re-check's findings on dispatch (P2-R1c), across the JSON loopback:
 *
 * - New high 2: a coordinator that may write the log no more (another engine bound its store to
 *   a team identity) refuses a worker's release and a replayed claim before it touches anything;
 *   a release whose log write is refused passes the refusal on with nothing closed; the worker
 *   reports a refused hand-back.
 * - New high 3: a revocation not yet confirmed is kept until its own adapter confirms it or the
 *   grant has lapsed, across a restart without that adapter; the broker's `{ failed: n > 0 }` is
 *   a failure, asked again until its tokens lapse (`pendingUntil`).
 * - R1a-H7: a live lease's close writes its head in the transaction that checks its fence, so a
 *   later lease's head written in between is never overwritten by the older one.
 * - R1a-H8: a claim is assigned under the grant as the transport proves it at assignment, so a
 *   quiet worker whose grant went while its claim waited (or while its request was prepared)
 *   gets nothing, with no other call from the worker.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import {
  type AgentStageOutcome,
  type AttemptAssignment,
  gitChangeHash,
  memoryStore,
} from "@agentrail/workflow";
import { describe, expect, it, vi } from "vitest";
import {
  type InboundPeerRequest,
  NODE_HEADER,
  type PeerIdentity,
  type TransportCaller,
  WORKER_ROUTES,
} from "../src/contract.ts";
import { callOf, reauthenticateWith } from "../src/worker-routes.ts";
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

/** What a lease still holds, as each fake sees it, and its record. */
async function held(c: Coordinator, a: AttemptAssignment) {
  const session = a.access.git?.id ?? "";
  const rec = await c.t.scheduler.workers.lease(a.lease.leaseId);
  return {
    closed: rec?.closed,
    unrevoked: rec?.unrevoked,
    frozen: c.git.session(session)?.frozen,
    git: c.git.works(session),
    plane: c.plane.allows("stable-alice-mbp", session),
    model: c.models.valid(c.models.nth(1)),
    broker: c.broker.revoked.length,
  };
}

const UNTOUCHED = {
  closed: undefined,
  unrevoked: undefined,
  frozen: false,
  git: true,
  plane: true,
  model: true,
  broker: 0,
};

const pending = async (c: Coordinator, a: AttemptAssignment) =>
  (await c.t.scheduler.workers.lease(a.lease.leaseId))?.unrevoked;

describe("a coordinator without writer authority (new high 2)", () => {
  it("refuses a release before it touches the lease, which stays live and its worker's", async () => {
    const { c, alice, runId } = await one();
    const a = await claimed(alice, "c-1");
    const ref = a.request.pushRef ?? "";
    c.git.push(a.access.git?.id ?? "", ref, shaFor(a.request));
    // Another engine binds the store to its identity: this coordinator may write it no more.
    const rival = await c.rival({ identity: TEAM });
    expect(await c.t.engine.core.authority()).toMatchObject({ state: "replica" });
    const r = await alice.service.release("alice-mbp", a.lease.fence, "shutdown");
    expect(r).toMatchObject({ ok: false, error: { code: "not_coordinator" } });
    expect(await held(c, a)).toEqual(UNTOUCHED);
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
    expect(await c.t.scheduler.workers.acceptedHead(runId, ref)).toBeUndefined();
    // The durable lease is still alice's: the coordinator that may write the store renews it.
    expect((await rival.engine.core.leases.renew(a.lease.fence, 60_000)).ok).toBe(true);
  });

  it("refuses a replayed claim before it closes the claimed lease's access", async () => {
    const { c, alice } = await one();
    // The claim is granted and its answer lost; a restart forgets the reply.
    alice.link.loseOn(WORKER_ROUTES.claim);
    expect((await alice.claim("c-1")).ok).toBe(false);
    await c.restart();
    expect((await alice.hello()).ok).toBe(true);
    await c.rival({ identity: TEAM });
    const untouched = () => {
      const sessions = c.git.sessions();
      expect(sessions).toHaveLength(1);
      expect(sessions.every((s) => !s.closed && !s.frozen)).toBe(true);
      expect(c.plane.grants().every((g) => !g.revoked)).toBe(true);
      expect(c.models.token(c.models.nth(1))?.revoked).toBe(false);
      expect(c.broker.revoked).toEqual([]);
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "not_coordinator" },
    });
    untouched();
    // Its lease ran out meanwhile: the access would be closed with no log write at all.
    c.clock.now += 61_000;
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "not_coordinator" },
    });
    untouched();
  });

  it("passes the log's refusal of a release on to the worker, closing nothing", async () => {
    const { c, alice, runId } = await one();
    const a = await claimed(alice, "c-1");
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", shaFor(a.request));
    const core = c.t.engine.core;
    const before = await core.authority();
    await c.rival({ identity: TEAM });
    // The authority check raced the binding and still says coordinator; the log refuses.
    const spy = vi.spyOn(core, "authority").mockImplementation(async () => before);
    const r = await alice.service.release("alice-mbp", a.lease.fence, "shutdown");
    spy.mockRestore();
    expect(r).toMatchObject({ ok: false, error: { code: "not_coordinator" } });
    expect(await held(c, a)).toEqual(UNTOUCHED);
    expect(ofType(await c.t.events(runId), "lease.released")).toEqual([]);
  });

  it("is reported by the worker whose hand-back at shutdown it refused", async () => {
    const { c, alice } = await one();
    alice.executor.script.push("hang");
    expect(await alice.runner.poll()).toBe(true);
    for (let i = 0; i < 50 && c.git.sessions().length === 0; i++)
      await new Promise((r) => setTimeout(r, 1));
    await c.rival({ identity: TEAM });
    await alice.runner.stop();
    expect(alice.errors.map(String)).toEqual([
      expect.stringContaining("the lease wasn't handed back (not_coordinator"),
    ]);
    expect(c.git.sessions().every((s) => !s.closed)).toBe(true);
  });
});

describe("revocations not yet confirmed (new high 3)", () => {
  it("keeps a pending revocation across a restart without its adapter, until the adapter confirms it", async () => {
    const { c, alice } = await one();
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    const head = shaFor(a.request);
    c.git.push(session, a.request.pushRef ?? "", head);
    c.plane.failRevokes(1);
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    expect(await pending(c, a)).toEqual(["dataPlane"]);
    // A coordinator started without the data plane can't revoke it: the grant stays owed.
    await c.restart({ without: ["dataPlane"] });
    await tick(c, 2);
    expect(await pending(c, a)).toEqual(["dataPlane"]);
    expect(c.plane.allows("stable-alice-mbp", session)).toBe(true);
    // With the data plane back, its own adapter revokes it.
    await c.restart();
    await tick(c, 1);
    expect(c.plane.allows("stable-alice-mbp", session)).toBe(false);
    expect(await pending(c, a)).toBeUndefined();
  });

  it("owes a grant's revocation when the process that closes the lease has no adapter for it", async () => {
    const { c, alice } = await one();
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    await c.restart({ without: ["dataPlane"] });
    // Alice stops renewing; the lease runs out, and the sweep closes it.
    c.clock.now += 61_000;
    await tick(c, 1);
    const rec = await c.t.scheduler.workers.lease(a.lease.leaseId);
    expect(rec?.closed?.why).toBe("expired");
    expect(rec?.unrevoked).toEqual(["dataPlane"]);
    expect(c.git.session(session)?.closed).toBe(true);
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.revoked).toBe(false);
    await c.restart();
    await tick(c, 1);
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.revoked).toBe(true);
    expect(await pending(c, a)).toBeUndefined();
  });

  it("drops a pending grant once it has lapsed on its own clock, adapter or not", async () => {
    const { c, alice } = await one();
    const a = await claimed(alice, "c-1");
    await c.restart({ without: ["dataPlane"] });
    c.clock.now += 61_000;
    await tick(c, 1);
    expect(await pending(c, a)).toEqual(["dataPlane"]);
    const cap = (await c.t.scheduler.workers.lease(a.lease.leaseId))?.cap ?? 0;
    // Past the hard cap and one TTL, the grant has lapsed on factory-net's clock.
    c.clock.now = cap + 60_000;
    await tick(c, 1);
    expect(await pending(c, a)).toBeUndefined();
  });

  it("counts the broker's failed upstream revocations as a failure, and asks it again", async () => {
    const { c, alice } = await one();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    c.broker.failing = 1;
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    expect(await pending(c, a)).toEqual(["broker"]);
    await tick(c, 1);
    const asked = c.broker.revoked.filter(([, leaseId]) => leaseId === a.lease.leaseId);
    expect(asked).toHaveLength(2);
    expect(await pending(c, a)).toBeUndefined();
  });

  it("asks the broker again until its failed tokens lapse, past the lease's own cap", async () => {
    const { c, alice } = await one();
    const a = await claimed(alice, "c-1");
    const cap = (await c.t.scheduler.workers.lease(a.lease.leaseId))?.cap ?? 0;
    const until = cap + 2 * 3_600_000;
    c.broker.failing = 1_000;
    c.broker.pendingUntil = Math.floor(until / 1000);
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    expect(await pending(c, a)).toEqual(["broker"]);
    // The lease's other grants have lapsed; the broker's upstream tokens haven't.
    c.clock.now = cap + 120_000;
    await tick(c, 1);
    expect(await pending(c, a)).toEqual(["broker"]);
    const asked = c.broker.revoked.length;
    c.clock.now = Math.floor(until / 1000) * 1000;
    await tick(c, 1);
    expect(await pending(c, a)).toBeUndefined();
    expect(c.broker.revoked.length).toBe(asked);
  });
});

/**
 * A store that runs `after` once, right after the next transaction that reads the lease
 * generation (core's lease check, and the dispatcher's), once `arm` was called.
 */
function hookedStore() {
  const inner = memoryStore();
  const hook: { armed: boolean; after: (() => Promise<void>) | undefined } = {
    armed: false,
    after: undefined,
  };
  const store: EventStore = {
    close: () => inner.close(),
    async transaction<T>(work: (tx: StoreTransaction) => Promise<T>) {
      let checked = false;
      const out = await inner.transaction((tx) =>
        work({
          ...tx,
          get(bucket, key) {
            if (bucket === "clock" && key === "generation") checked = true;
            return tx.get(bucket, key);
          },
        }),
      );
      const after = hook.armed && checked ? hook.after : undefined;
      if (after) {
        hook.armed = false;
        hook.after = undefined;
        await after();
      }
      return out;
    },
  };
  return { store, hook };
}

describe("a live lease's head on close (R1a-H7)", () => {
  it("is written in the transaction that checks its fence, so a later lease's head stands", async () => {
    const { store, hook } = hookedStore();
    const freezing = { once: () => {} };
    const { c, alice, runId } = await one({ store, git: { onFreeze: () => freezing.once() } });
    const bob = workerFor(c, "bob-mbp");
    await bob.hello();
    const a = await claimed(alice, "c-1");
    const ref = a.request.pushRef ?? "";
    const older = shaFor(a.request, "-alice");
    const newer = shaFor(a.request, "-bob");
    c.git.push(a.access.git?.id ?? "", ref, older);
    // Once alice's session is frozen, right after the next fence check: her lease runs out, the
    // sweep reclaims the attempt, and bob's lease pushes and hands back a newer head.
    freezing.once = () => {
      freezing.once = () => {};
      hook.armed = true;
      hook.after = async () => {
        c.clock.now += 61_000;
        await c.t.scheduler.workers.sweep();
        const b = await claimed(bob, "c-b");
        c.git.push(b.access.git?.id ?? "", ref, newer);
        expect((await bob.service.release("bob-mbp", b.lease.fence, "shutdown")).ok).toBe(true);
      };
    };
    await alice.service.release("alice-mbp", a.lease.fence, "shutdown");
    expect(hook.after).toBeUndefined();
    expect((await c.t.scheduler.workers.acceptedHead(runId, ref))?.sha).toBe(newer);
  });
});

describe("a claim and the grant as it stands now (R1a-H8)", () => {
  it("assigns nothing to a quiet worker whose grant was revoked while its claim waited", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const polling = alice.claim("c-1", { waitMs: 600 });
    await new Promise((r) => setTimeout(r, 20));
    // The directory drops alice's worker grant; alice makes no other call.
    alice.identity.roles = [];
    const runId = await c.submit();
    c.t.scheduler.workers.kick();
    expect(await polling).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(ofType(await c.t.events(runId), "lease.granted")).toEqual([]);
  });

  it("assigns nothing from a pool removed from a quiet worker's grant while its claim waited", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const polling = alice.claim("c-1", { waitMs: 600 });
    await new Promise((r) => setTimeout(r, 20));
    alice.identity.pools = ["gpu"];
    const runId = await c.submit();
    c.t.scheduler.workers.kick();
    expect(await polling).toEqual({ ok: true, value: null });
    expect(ofType(await c.t.events(runId), "lease.granted")).toEqual([]);
  });

  it("grants nothing while the grant can't be checked, and says to try again", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    c.directory.down = true;
    expect(await alice.claim("c-1")).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(ofType(await c.t.events(runId), "lease.granted")).toEqual([]);
    c.directory.down = false;
    expect((await claimed(alice, "c-2")).lease.fence.holder).toBe("alice-mbp");
  });

  it("hands the attempt back when the grant goes while its request is prepared", async () => {
    const during = { prepare: () => {} };
    const c = await coordinatorFor({ preparing: () => during.prepare() });
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    during.prepare = () => {
      alice.identity.pools = [];
    };
    expect(await alice.claim("c-1")).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    const events = await c.t.events(runId);
    expect(ofType(events, "lease.granted")).toHaveLength(1);
    expect(ofType(events, "lease.released")).toHaveLength(1);
    // Nothing was opened for it.
    expect(c.git.sessions()).toEqual([]);
    expect(c.plane.grants()).toEqual([]);
    // With the pool back in her grant, the attempt is offered again and hers.
    during.prepare = () => {};
    alice.identity.pools = ["local"];
    expect((await claimed(alice, "c-2")).lease.fence.holder).toBe("alice-mbp");
  });

  it("proves a tailnet peer again from its call's transport fields, and keeps a Unix peer's grant", async () => {
    const seen: TransportCaller[] = [];
    const tailnet: PeerIdentity = {
      transport: "tailnet",
      node: "alice-mbp",
      key: "stable-alice-mbp",
      roles: ["worker"],
      pools: ["local"],
    };
    const again = reauthenticateWith({
      async authenticate(caller) {
        seen.push(caller);
        return { ok: true, value: { ...tailnet, pools: [] } };
      },
    });
    const request: InboundPeerRequest = {
      method: "POST",
      path: WORKER_ROUTES.claim,
      headers: { [NODE_HEADER]: "alice-mbp", [REMOTE_ADDR_HEADER]: "100.64.0.7:41641" },
      body: new Uint8Array(),
      signal: new AbortController().signal,
    };
    expect(callOf(tailnet, request)).toEqual({
      declaredNode: "alice-mbp",
      remoteAddr: "100.64.0.7:41641",
    });
    expect(await again(tailnet, callOf(tailnet, request))).toEqual({
      ok: true,
      value: { ...tailnet, pools: [] },
    });
    expect(seen).toEqual([
      { transport: "tailnet", declaredNode: "alice-mbp", remoteAddr: "100.64.0.7:41641" },
    ]);
    const unix: PeerIdentity = {
      transport: "unix",
      node: "box-1",
      key: "unix:501",
      roles: ["worker"],
      pools: ["local"],
    };
    expect(await again(unix, callOf(unix, request))).toEqual({ ok: true, value: unix });
    expect(seen).toHaveLength(1);
    // An HTTPS peer keeps no cached grant either: it is proved again by the authenticator, with
    // its key, and only the authenticator decides (the tailnet one refuses it: see auth.test.ts,
    // "refuses a caller the transport can't vouch for").
    const https: PeerIdentity = { ...tailnet, transport: "https" };
    await again(https, callOf(https, request));
    expect(seen.at(-1)).toEqual({
      transport: "https",
      declaredNode: "alice-mbp",
      key: "stable-alice-mbp",
    });
  });
});
