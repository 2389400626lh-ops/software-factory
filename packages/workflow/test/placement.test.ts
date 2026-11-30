import { expect, it } from "vitest";
import { memoryStore } from "../src/memory-store.ts";
import { placementStore, type TenantPlacementBacking, workerPlacements } from "../src/placement.ts";

function fixture(tenantBacking?: TenantPlacementBacking) {
  const store = memoryStore(),
    scope = { tenantId: "t", teamId: "x" };
  let clock = 0,
    epoch = 1;
  const peer = { transport: "https" as const, node: "dev", key: "test-device-key" };
  const live = new Set<string>();
  const workers = workerPlacements({
    store,
    ...(tenantBacking && { tenantBacking }),
    now: () => clock,
    quota: async () => ({
      tenantConcurrent: 1,
      teamConcurrent: 1,
      remainingSeconds: 5,
      maxTtlMs: 250,
    }),
    authorized: async (p) => p.epoch === epoch,
    install: async (_, grant) => {
      expect(grant.device.key).toBe(peer.key);
      live.add(grant.id);
    },
    confirms: async (_, grant) => live.has(grant.id),
    revoke: async (_, grant) => {
      live.delete(grant.id);
    },
    settle: async () => {},
  });
  const grant = { role: "worker" as const, pools: ["team"], tags: ["gpu"] };
  const r = {
    ...scope,
    epoch,
    leaseId: "l",
    pool: "team",
    attemptId: "attempt",
    tags: ["gpu"],
    ttlMs: 500,
  };
  return {
    scope,
    peer,
    workers,
    grant,
    r,
    store,
    live,
    tick() {
      clock = 300;
    },
    promote() {
      epoch++;
    },
  };
}
it("redeems an expiring signed-join enrollment only in its scope and only once", async () => {
  const f = fixture();
  const token = await f.workers.issue(f.scope, f.peer, f.grant, 200);
  await expect(
    f.workers.join({ ...f.scope, tenantId: "sibling" }, f.peer, token),
  ).rejects.toThrow();
  await expect(f.workers.join(f.scope, { ...f.peer, key: "other" }, token)).rejects.toThrow();
  await f.workers.join(f.scope, f.peer, token);
  await expect(f.workers.join(f.scope, f.peer, token)).rejects.toThrow();
  const old = await f.workers.issue(f.scope, f.peer, f.grant, 200);
  f.tick();
  await expect(f.workers.join(f.scope, f.peer, old)).rejects.toThrow();
});
it("matches only stored grant tags and outbound device identity through reconnect", async () => {
  const f = fixture();
  await f.workers.join(f.scope, f.peer, await f.workers.issue(f.scope, f.peer, f.grant, 200));
  await expect(f.workers.reserve({ ...f.r, tags: ["admin"] }, f.peer)).rejects.toThrow();
  await expect(f.workers.reserve({ ...f.r, pool: "another" }, f.peer)).rejects.toThrow();
  const p = await f.workers.reserve(f.r, f.peer);
  expect(p.computeOrigin).toBe("byo_worker");
  expect(p.expiresAt).toBe(250);
  expect(await f.workers.reconnect(f.scope, f.peer, p.leaseId, 1)).toEqual(p);
  await expect(
    f.workers.reconnect({ ...f.scope, teamId: "sibling" }, f.peer, p.leaseId, 1),
  ).rejects.toThrow();
  await expect(
    f.workers.reconnect(f.scope, { ...f.peer, key: "sibling" }, p.leaseId, 1),
  ).rejects.toThrow();
  f.live.clear();
  await expect(f.workers.reconnect(f.scope, f.peer, p.leaseId, 1)).rejects.toThrow();
});
it("revokes existing stream grants on forget, expiry, cancellation and promotion", async () => {
  for (const why of ["forget", "expiry", "cancel", "epoch"]) {
    const f = fixture();
    await f.workers.join(f.scope, f.peer, await f.workers.issue(f.scope, f.peer, f.grant, 200));
    await f.workers.reserve(f.r, f.peer);
    if (why === "expiry") f.tick();
    if (why === "epoch") f.promote();
    await f.workers.reap(
      f.scope,
      why === "forget"
        ? { device: f.peer }
        : why === "cancel"
          ? { leaseId: "l" }
          : why === "epoch"
            ? { epoch: 2 }
            : {},
    );
    expect(f.live.size).toBe(0);
    await expect(f.workers.reconnect(f.scope, f.peer, "l", 1)).rejects.toThrow();
    if (why === "forget")
      await expect(
        f.workers.reserve({ ...f.r, attemptId: "new", leaseId: "new" }, f.peer),
      ).rejects.toThrow();
    expect(await placementStore(f.store).transaction("t", async (rows) => rows[0]?.state)).toBe(
      "released",
    );
  }
});

it("exposes the HTTPS membership port and fences unused tokens at forget", async () => {
  const f = fixture(),
    membership = f.workers.membership(f.scope);
  const old = await f.workers.issue(f.scope, f.peer, f.grant, 200);
  await membership.join(f.peer, await f.workers.issue(f.scope, f.peer, f.grant, 200));
  expect(await membership.grant(f.peer)).toEqual(f.grant);
  await membership.retire(f.peer);
  expect(await membership.grant(f.peer)).toBeUndefined();
  await expect(membership.join(f.peer, old)).rejects.toThrow();
});

it("enforces tenant quota across team stores and retains only a bounded released history", async () => {
  const shared = memoryStore();
  const backing: TenantPlacementBacking = {
    transaction: (tenant, fn) => {
      expect(tenant).toBe("t");
      return shared.transaction(fn);
    },
  };
  const a = fixture(backing),
    b = fixture(backing);
  const sibling = { ...b.scope, teamId: "second" };
  try {
    await a.workers.join(a.scope, a.peer, await a.workers.issue(a.scope, a.peer, a.grant, 200));
    await b.workers.join(sibling, b.peer, await b.workers.issue(sibling, b.peer, b.grant, 200));
    const active = await a.workers.reserve(a.r, a.peer);
    await expect(b.workers.reserve({ ...b.r, ...sibling }, b.peer)).rejects.toThrow("quota");
    const placements = placementStore(b.store, backing);
    await placements.transaction("t", async (rows) => {
      for (let i = 0; i < 1100; i++)
        rows.push({ ...active, leaseId: "released-" + i, state: "released" });
    });
    await placements.transaction("t", async (rows) => {
      expect(rows).toHaveLength(1025);
      expect(rows[0]).toEqual(active);
      expect(rows.some((p) => p.leaseId === "released-0")).toBe(false);
    });
  } finally {
    await Promise.all([a.store.close(), b.store.close(), shared.close()]);
  }
});
