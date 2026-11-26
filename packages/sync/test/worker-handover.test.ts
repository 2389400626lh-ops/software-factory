/**
 * The narrow re-check's findings on dispatch (P2-R1d), across the JSON loopback:
 *
 * - New high: a claim's lease is renewed from its claim until its assignment is handed out (the
 *   request's preparation, the grant asked again, the access opened), and its fence is renewed
 *   once more, last. A lease that ran out meanwhile hands nothing out: it closes what was opened
 *   for it and refuses. A slow opening moves the access on with the lease.
 * - Item 2 (R1a-H7, R1c-H3): a broker revocation is owed until the broker confirms it, or gave the
 *   time its tokens lapse; the lease's cap and one TTL never clear it.
 * - Item 3 (R1a-H8): without `reauthenticate`, the routes serve a tailnet worker no claim from
 *   the grant its call carried; a Unix socket's worker keeps its configured grant.
 * - New medium: what the dispatcher keeps for a worker between calls is its grant, its identity
 *   and its call's transport fields, never the call (an upload's body).
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { type AgentStageOutcome, type AttemptAssignment, gitChangeHash } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import type { PeerIdentity } from "../src/contract.ts";
import { workerClient } from "../src/worker-client.ts";
import { grantOf, workerRoutes } from "../src/worker-routes.ts";
import { loopback } from "./worker-fakes.ts";
import {
  type Coordinator,
  coordinatorFor,
  HELLO,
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

/** The dispatcher's renewal timers fire, and the renewals they start are answered. */
async function renewals(c: Coordinator) {
  c.leaseTimers.fire();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
}

/** A coordinator with 1,000 ms leases, alice welcomed, one run submitted. */
async function short() {
  const during = { prepare: () => {} };
  const c = await coordinatorFor({ ttlMs: 1_000, preparing: () => during.prepare() });
  const alice = workerFor(c, "alice-mbp");
  await alice.hello();
  const runId = await c.submit();
  return { c, alice, runId, during };
}

describe("a claim's lease until its assignment is handed out (R1d new high)", () => {
  it("hands out a lease renewed through a grant check slower than the lease, with its full time", async () => {
    const { c, alice, runId, during } = await short();
    // The check at assignment, once the request is prepared, takes 1,100 ms on the coordinator's
    // clock; the lease's renewal timer fires halfway through it.
    during.prepare = () => {
      c.hooks.checking = async () => {
        c.clock.now += 500;
        await renewals(c);
        c.clock.now += 600;
      };
    };
    const start = c.clock.now;
    const a = await claimed(alice, "c-1");
    expect(c.clock.now).toBe(start + 1_100);
    expect(a.lease.remainingMs).toBe(1_000);
    expect(a.lease.expiresAt).toBe(c.clock.now + 1_000);
    // Its access lapses with it, and it is alice's and live.
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.expiresAt).toBe(a.lease.expiresAt);
    expect(c.models.valid(c.models.nth(1))).toBe(true);
    expect((await c.t.engine.core.leases.renew(a.lease.fence, 1_000)).ok).toBe(true);
    expect(ofType(await c.t.events(runId), "lease.expired")).toEqual([]);
  });

  it("refuses when the grant check outlasted the lease, and opens nothing for it", async () => {
    const { c, alice, runId, during } = await short();
    // 1,100 ms with no renewal: the lease runs out during the check.
    during.prepare = () => {
      c.hooks.checking = () => {
        c.clock.now += 1_100;
      };
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "expired" },
    });
    expect(c.git.sessions()).toEqual([]);
    expect(c.plane.grants()).toEqual([]);
    expect(c.models.token(c.models.nth(1))).toBeUndefined();
    // The sweep reclaims the attempt, and it is offered again.
    during.prepare = () => {};
    await tick(c, 1);
    expect(ofType(await c.t.events(runId), "lease.expired")).toHaveLength(1);
    const again = await claimed(alice, "c-2");
    expect(again.lease.remainingMs).toBe(1_000);
    expect(c.git.works(again.access.git?.id ?? "")).toBe(true);
  });

  it("closes everything it opened when opening the access outlasted the lease, and refuses", async () => {
    const { c, alice, runId } = await short();
    // The data-plane install, the last grant opened, takes 1,100 ms with no renewal.
    c.hooks.installing = () => {
      c.clock.now += 1_100;
    };
    expect(await alice.claim("c-1")).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "expired" },
    });
    const [granted] = ofType(await c.t.events(runId), "lease.granted");
    const leaseId = (granted?.payload as { leaseId: string } | undefined)?.leaseId ?? "";
    const sessions = c.git.sessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.closed).toBe(true);
    expect(c.models.token(c.models.nth(1))?.revoked).toBe(true);
    expect(c.plane.grant(`dp:${leaseId}`)?.revoked).toBe(true);
    expect(c.broker.revoked).toEqual([[runId, leaseId]]);
    const rec = await c.t.scheduler.workers.lease(leaseId);
    expect(rec?.closed?.why).toBe("expired");
    expect(rec?.unrevoked).toBeUndefined();
  });

  it("moves the access on with the lease when opening it was slow and the lease was kept", async () => {
    const { c, alice } = await short();
    // The model token's mint takes 1,100 ms; the lease's renewal timer fires halfway through.
    c.hooks.minting = async () => {
      c.clock.now += 500;
      await renewals(c);
      c.clock.now += 600;
    };
    const a = await claimed(alice, "c-1");
    expect(a.lease.remainingMs).toBe(1_000);
    const session = a.access.git?.id ?? "";
    // Each grant lapses with the lease (the session one TTL after it), not where the lease stood
    // when the grant was opened.
    expect(c.git.session(session)?.expiresAt).toBe(a.lease.expiresAt + 1_000);
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.expiresAt).toBe(a.lease.expiresAt);
    expect(c.models.token(c.models.nth(1))?.expiresAt).toBe(a.lease.expiresAt);
    c.clock.now = a.lease.expiresAt - 1;
    expect(c.git.works(session)).toBe(true);
    expect(c.plane.allows("stable-alice-mbp", session)).toBe(true);
    expect(c.models.valid(c.models.nth(1))).toBe(true);
  });
});

describe("a broker revocation (R1a-H7, R1c-H3)", () => {
  const pending = async (c: Coordinator, a: AttemptAssignment) =>
    (await c.t.scheduler.workers.lease(a.lease.leaseId))?.unrevoked;

  it("is owed while the broker is absent, past the cap and one TTL, and asked when it is back", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    await c.submit();
    const a = await claimed(alice, "c-1");
    const cap = (await c.t.scheduler.workers.lease(a.lease.leaseId))?.cap ?? 0;
    // The process that closes the lease has no broker.
    await c.restart({ without: ["broker"] });
    c.clock.now += 61_000;
    await tick(c, 1);
    expect(await pending(c, a)).toEqual(["broker"]);
    // Past the cap and one TTL: every other grant has lapsed, the broker's tokens haven't.
    c.clock.now = cap + 60_000 + 1;
    await tick(c, 1);
    expect(await pending(c, a)).toEqual(["broker"]);
    expect(c.broker.revoked).toEqual([]);
    // The broker is back: the revocation is asked of it, and confirmed.
    await c.restart();
    await tick(c, 1);
    expect(c.broker.revoked).toEqual([[a.request.runId, a.lease.leaseId]]);
    expect(await pending(c, a)).toBeUndefined();
  });

  it("is asked again past the cap while the broker fails without saying when its tokens lapse", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    await c.submit();
    const a = await claimed(alice, "c-1");
    const cap = (await c.t.scheduler.workers.lease(a.lease.leaseId))?.cap ?? 0;
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    c.broker.failing = 1_000;
    expect((await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).ok).toBe(
      true,
    );
    expect(await pending(c, a)).toEqual(["broker"]);
    c.clock.now = cap + 60_000 + 1;
    const asked = c.broker.revoked.length;
    await tick(c, 1);
    expect(await pending(c, a)).toEqual(["broker"]);
    expect(c.broker.revoked.length).toBeGreaterThan(asked);
    c.broker.failing = 0;
    await tick(c, 1);
    expect(await pending(c, a)).toBeUndefined();
  });
});

describe("the default routes and a tailnet worker's cached grant (R1a-H8)", () => {
  /** A worker over `routes`, as `identity` (what the transport proved). */
  const client = (routes: ReturnType<typeof workerRoutes>, identity: PeerIdentity) => {
    const link = loopback(() => routes, identity);
    return workerClient({
      transport: link.transport,
      coordinator: { transport: "tailnet", host: "mini" },
    });
  };
  const claim = (service: ReturnType<typeof client>, node: string, claimId: string) =>
    service.claim(node, { claimId, free: 1, waitMs: 0 }, new AbortController().signal);

  it("serve a tailnet worker no claim from its cached grant, and a Unix socket's worker its own", async () => {
    const c = await coordinatorFor();
    // Mounted with no way to prove a worker again.
    const routes = workerRoutes(c.t.scheduler.workers);
    const tailnet: PeerIdentity = {
      transport: "tailnet",
      node: "alice-mbp",
      key: "stable-alice-mbp",
      roles: ["worker"],
      pools: ["local"],
      tags: [],
    };
    const alice = client(routes, tailnet);
    expect((await alice.hello("alice-mbp", HELLO)).ok).toBe(true);
    const runId = await c.submit();
    // Her grant allows the pool, as her call proved it; it isn't proved again, so nothing.
    expect(await claim(alice, "alice-mbp", "c-1")).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(ofType(await c.t.events(runId), "lease.granted")).toEqual([]);
    const box = client(routes, {
      transport: "unix",
      node: "box-1",
      key: "unix:501",
      roles: ["worker"],
      pools: ["local"],
      tags: [],
    });
    expect((await box.hello("box-1", HELLO)).ok).toBe(true);
    const assigned = await claim(box, "box-1", "c-2");
    expect(assigned).toMatchObject({ ok: true, value: { lease: { fence: { holder: "box-1" } } } });
  });
});

/** Every byte buffer reachable through `value`'s own properties (functions aren't walked). */
function buffers(value: unknown, seen = new Set<unknown>()): unknown[] {
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return [value];
  return Object.values(value).flatMap((v) => buffers(v, seen));
}

describe("what the dispatcher keeps for a worker (R1d new medium)", () => {
  it("is its grant, its identity and its call's transport fields, never an upload's body", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    await c.submit();
    const a = await claimed(alice, "c-1");
    // Alice's latest call uploads 1 MiB under her lease.
    const body = new Uint8Array(1 << 20).fill(7);
    await alice.remote(a.lease.fence).put(body, "application/octet-stream");
    const kept = c.t.scheduler.workers.admitted("alice-mbp");
    expect(kept).toEqual({
      grant: grantOf(alice.identity),
      check: {
        proof: { peer: alice.identity, call: { declaredNode: "alice-mbp", remoteAddr: "" } },
        ask: expect.any(Function),
      },
    });
    expect(buffers(kept)).toEqual([]);
    // The check's `ask` is the routes' own, the same for every call and worker: it closes over
    // nothing of any one call.
    const bob = workerFor(c, "bob-mbp");
    await bob.hello();
    expect(c.t.scheduler.workers.admitted("bob-mbp")?.check?.ask).toBe(kept?.check?.ask);
  });
});
