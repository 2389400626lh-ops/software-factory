import { noCapabilities, type Sandbox, SandboxError, type SandboxRef } from "@agentrail/sandbox";
import {
  type CloudClient,
  type CloudRequest,
  hostedPool,
  openByoAccount,
  type Placement,
  type PlacementStore,
  type PoolAccount,
  platformComputeMs,
} from "@agentrail/sandbox/hosted-pool";
import { describe, expect, it, vi } from "vitest";

function fixture() {
  const db = new Map<string, Placement[]>();
  let tail = Promise.resolve();
  const store: PlacementStore = {
    transaction(tenant, fn) {
      const result = tail.then(async () => {
        const rows = structuredClone(db.get(tenant) ?? []);
        const value = await fn(rows);
        db.set(tenant, rows);
        return value;
      });
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
  function cloud(id: "e2b" | "vercel") {
    const boxes = new Map<string, SandboxRef>();
    let failure: "before" | "after" | "none" | "auth" = "none";
    let listing = true;
    const destroyById = vi.fn(async (id: string) => {
      boxes.delete(id);
    });
    const client: CloudClient = {
      id,
      capabilities: () => noCapabilities,
      destroyById,
      async list() {
        if (!listing) throw new SandboxError("unavailable", "offline");
        return [...boxes.values()];
      }, // deliberately ignores filters
      async create(spec) {
        if (failure === "auth") throw new SandboxError("invalid", "invalid");
        if (failure === "before") throw new SandboxError("unavailable", "rate limited");
        const sandboxId = crypto.randomUUID();
        boxes.set(sandboxId, {
          id: sandboxId,
          state: "running",
          labels: spec.labels ?? {},
          isolation: "microvm",
        });
        if (failure === "after") throw new SandboxError("unavailable", "response lost");
        return { id: sandboxId, destroy: () => destroyById(sandboxId) } as Sandbox;
      },
    };
    return {
      client,
      boxes,
      destroyById,
      fail(mode: typeof failure) {
        failure = mode;
      },
      list(ready: boolean) {
        listing = ready;
      },
    };
  }
  const a = cloud("e2b"),
    b = cloud("vercel");
  const accounts: PoolAccount[] = [a, b].map((f, i) => ({
    accountRef: f.client.id,
    provider: i === 0 ? "e2b" : "vercel",
    computeOrigin: "hosted",
    priority: i,
    pools: ["workers"],
    allowedImages: [],
    region: "test",
    open: async () => f.client,
  }));
  let clock = 100;
  const settle = vi.fn(async () => {});
  const quota = { teamConcurrent: 1, tenantConcurrent: 1, maxTtlMs: 100, remainingSeconds: 10 };
  const router = () =>
    hostedPool({
      store,
      quota: async () => quota,
      settleDelayMs: 0,
      accounts,
      now: () => clock,
      authorized: async () => true,
      settle,
    });
  const pool = router();
  const request: CloudRequest = {
    tenantId: "a",
    teamId: "same",
    leaseId: "l",
    epoch: 1,
    attemptId: "i",
    pool: "workers",
    computeOrigin: "hosted",
    providers: ["e2b", "vercel"],
    spec: { ttlMs: 200 },
  };
  return {
    request,
    quota,
    pool,
    router,
    a,
    b,
    db,
    accounts,
    settle,
    tick() {
      clock += 101;
    },
  };
}
describe("hosted pool", () => {
  for (const failure of ["before", "after"] as const)
    it("reconciles " + failure + " create failure before failover", async () => {
      const f = fixture();
      f.a.fail(failure);
      const { placement } = await f.pool.reserve(f.request);
      expect(placement.provider).toBe("vercel");
      expect(placement.computeOrigin).toBe("hosted");
      expect(f.a.boxes.size).toBe(0);
      expect(placement.expiresAt - placement.createdAt).toBe(100);
      await f.pool.release(f.request, placement.leaseId);
      expect(f.settle).toHaveBeenCalledTimes(1);
    });
  it("retains a cleanup intent when reconciliation is unavailable", async () => {
    const f = fixture();
    f.a.fail("after");
    const create = f.a.client.create;
    f.a.client.create = async (spec) => {
      f.a.list(false);
      return create(spec);
    };
    await expect(f.pool.reserve(f.request)).rejects.toThrow();
    expect(f.db.get("a")?.[0]?.state).toBe("cleanup");
    expect(f.b.boxes.size).toBe(0);
    f.a.list(true);
    await f.router().reap(f.request);
    expect(f.a.boxes.size).toBe(0);
  });
  it("refuses authorization failures, ineligible pools and cost-origin fallback", async () => {
    const f = fixture();
    f.a.fail("auth");
    await expect(f.pool.reserve(f.request)).rejects.toThrow();
    expect(f.b.boxes.size).toBe(0);
    for (const patch of [
      { pool: "unlisted" },
      { computeOrigin: "byo_account" as const, accountRef: "e2b" },
      { region: "other" },
    ])
      await expect(f.pool.reserve({ ...f.request, ...patch })).rejects.toThrow();
  });
  it("reserves tenant and team capacity across competing requests", async () => {
    for (const sameTeam of [true, false]) {
      const f = fixture();
      f.quota.tenantConcurrent = sameTeam ? 2 : 1;
      const r = f.request;
      const results = await Promise.allSettled([
        f.pool.reserve(r),
        f.router().reserve({
          ...r,
          teamId: sameTeam ? r.teamId : "second",
          leaseId: "other",
          attemptId: "other",
        }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(f.a.boxes.size).toBe(1);
    }
  });
  it("reaps only matched placements across restart, cancel, expiry, revoke and epoch change", async () => {
    for (const trigger of [{ leaseId: "l" }, { epoch: 2 }, { accountRef: "e2b" }, {}]) {
      const f = fixture();
      const a = await f.pool.reserve(f.request);
      const b = await f.pool.reserve({ ...f.request, tenantId: "b" });
      f.a.boxes.set("unknown", {
        ...(f.a.boxes.get(a.sandbox.id) as SandboxRef),
        id: "unknown",
        labels: {},
      });
      if (!Object.keys(trigger).length) f.tick();
      await f.router().reap(f.request, trigger);
      expect([...f.a.boxes.keys()]).toEqual([b.sandbox.id, "unknown"]);
      expect(f.settle).toHaveBeenCalledTimes(1);
    }
  });
  it("fails closed when the recorded ID has foreign labels", async () => {
    const f = fixture();
    const a = await f.pool.reserve(f.request);
    const row = f.a.boxes.get(a.sandbox.id);
    if (!row) throw Error();
    row.labels = { ...row.labels, "ar.tenant": "foreign" };
    await expect(f.router().release(f.request, "l")).rejects.toThrow("operator review");
    expect(f.a.destroyById).not.toHaveBeenCalled();
  });
  it("isolates BYO accounts with colliding account and resource names", async () => {
    const f = fixture();
    f.accounts.splice(
      0,
      f.accounts.length,
      ...["a", "b"].map(
        (tenantId, i): PoolAccount => ({
          provider: "e2b",
          accountRef: "own",
          computeOrigin: "byo_account",
          scope: { tenantId, teamId: "same" },
          pools: ["workers"],
          priority: 0,
          region: "test",
          allowedImages: [],
          open: async () => ({ ...(i ? f.b : f.a).client, id: "e2b" }),
        }),
      ),
    );
    for (const tenantId of ["a", "b"])
      expect(
        (
          await f.pool.reserve({
            ...f.request,
            tenantId,
            accountRef: "own",
            computeOrigin: "byo_account",
          })
        ).placement.computeOrigin,
      ).toBe("byo_account");
    await f.router().reap(f.request, { accountRef: "own" });
    expect(f.b.boxes.size).toBe(1);
    expect(f.a.boxes.size).toBe(0);
  });
});
it("opens only same-scope sealed references and pins the provider API", async () => {
  const scope = { tenantId: "a", teamId: "x" };
  const binding = {
    ...scope,
    provider: "e2b" as const,
    accountRef: "own",
    credentialRef: "sealed/ref",
  };
  const open = vi.fn(async () => "test-token-byo");
  for (const bad of [
    { ...binding, tenantId: "b" },
    { ...binding, baseUrl: "https://example.invalid" },
  ])
    await expect(openByoAccount(scope, bad, open)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  let target = "";
  const client = await openByoAccount(scope, binding, open, async (url) => {
    target = new URL(url).origin;
    return Response.json([]);
  });
  await client.list();
  expect(target).toBe("https://api.e2b.app");
  expect(open).toHaveBeenCalledWith(binding);
});

it("keeps the reservation fenced while a canceled create is in flight", async () => {
  const f = fixture();
  const issued = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const create = f.a.client.create;
  f.a.client.create = async (spec) => {
    issued.resolve();
    await resume.promise;
    return create(spec);
  };
  const result = f.pool.reserve(f.request);
  await issued.promise;
  await f.router().release(f.request, f.request.leaseId);
  expect(f.db.get("a")?.[0]?.state).toBe("cleanup");
  expect(f.settle).not.toHaveBeenCalled();
  resume.resolve();
  await expect(result).rejects.toThrow();
  expect(f.a.boxes.size).toBe(0);
  expect(f.b.boxes.size).toBe(0);
  expect(f.db.get("a")?.[0]?.state).toBe("released");
});
it("keeps an unsettled seconds reservation and charges platform time only for hosted compute", async () => {
  const f = fixture();
  Object.assign(f.quota, { tenantConcurrent: 5, teamConcurrent: 5, remainingSeconds: 1 });
  const r = f.request;
  await f.pool.reserve(r);
  f.tick();
  await expect(f.pool.reserve({ ...r, attemptId: "second", leaseId: "next" })).rejects.toThrow(
    "quota",
  );
  expect(platformComputeMs("hosted", 1000)).toBe(1000);
  expect(platformComputeMs("byo_account", 1000)).toBe(0);
  expect(platformComputeMs("byo_worker", 1000)).toBe(0);
});

it("fails over a provider outage discovered before issuing create", async () => {
  const f = fixture();
  f.a.list(false);
  const result = await f.pool.reserve(f.request);
  expect(result.placement.provider).toBe("vercel");
  expect(f.a.boxes.size).toBe(0);
});

it("re-lists an ambiguous create before failover and reports unowned labelled inventory", async () => {
  const f = fixture();
  f.a.fail("after");
  const list = f.a.client.list;
  let missed = false;
  f.a.client.list = async (...args) => {
    if (f.a.boxes.size && !missed) {
      missed = true;
      return [];
    }
    return list(...args);
  };
  const { sandbox } = await f.pool.reserve(f.request);
  expect(missed).toBe(true);
  expect(f.a.boxes.size).toBe(0);
  const active = f.b.boxes.get(sandbox.id)!;
  f.b.boxes.set("unowned", {
    ...active,
    id: "unowned",
    labels: { ...active.labels, "ar.lease": "unknown" },
  });
  expect(await f.pool.reap(f.request)).toEqual([
    { accountRef: "vercel", provider: "vercel", sandboxId: "unowned" },
  ]);
  expect(f.b.boxes.has("unowned")).toBe(true);
});
