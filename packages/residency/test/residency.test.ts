import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  assertOpaquePushPayload,
  type CellPlacement,
  createPlacementGuard,
  createPlacementRegistry,
  guardSinkCall,
  type PlacementFence,
  type ResidencySinkKind,
  type SinkTarget,
} from "../src/index.ts";

const scope = { tenantId: "tenant-a", teamId: "engineering" };
const home = {
  ...scope,
  cellId: "cell-eu",
  region: "eu",
  generation: 3,
  status: "active",
  allowedRegions: ["eu"],
  updatedAt: "2026-12-05T00:00:00Z",
} satisfies CellPlacement;
const fence: PlacementFence = {
  tenantId: home.tenantId,
  cellId: home.cellId,
  region: home.region,
  generation: home.generation,
};
const push = { v: 1, workspaceId: "ws-1", runId: "r_test123", kind: "approval" };
const sinks = {
  database: true,
  blob_store: true,
  temporal_history: true,
  backup_store: true,
  log_sink: true,
  dead_letter: true,
  snapshot_store: true,
  kms: true,
  queue: true,
  worker: true,
  model_proxy_upstream: true,
  mcp_upstream: true,
  push_delivery: true,
  webhook_relay: true,
  telemetry_exporter: true,
  nats_cross_cell_link: true,
} satisfies Record<ResidencySinkKind, true>;
function target(sink: ResidencySinkKind, endpoint = fence): SinkTarget {
  return sink === "push_delivery"
    ? { sink, fence: endpoint, payload: push }
    : { sink, fence: endpoint };
}
const sinkKinds = Object.keys(sinks) as ResidencySinkKind[];
for (const sink of sinkKinds) {
  describe(sink, () => {
    const cases = [
      ["missing_placement", undefined, fence],
      ["cell_suspended", { ...home, status: "suspended" }, fence],
      ["cell_suspended", { ...home, status: "migrating" }, fence],
      ["stale_generation", home, { ...fence, generation: 2 }],
      [
        sink === "nats_cross_cell_link" ? "cross_cell_forbidden" : "cell_mismatch",
        home,
        { ...fence, cellId: "cell-us" },
      ],
      ["region_mismatch", home, { ...fence, region: "us" }],
      ["region_mismatch", { ...home, allowedRegions: ["us"] }, fence],
    ] as const;
    for (const [code, placement, endpoint] of cases) {
      it(`rejects ${placement?.status ?? "absent"} / ${endpoint.region} / ${code} before dispatch`, async () => {
        const registry = createPlacementRegistry();
        if (placement) registry.set(placement);
        const send = vi.fn();
        expect(await guardSinkCall(registry, scope, target(sink, endpoint), send)).toMatchObject({
          ok: false,
          code,
          sink,
        });
        expect(send).toHaveBeenCalledTimes(0);
      });
    }
    it("dispatches only permitted local effects", async () => {
      const registry = createPlacementRegistry();
      registry.set(home);
      const send = vi.fn(() => 123);
      const result = await guardSinkCall(registry, scope, target(sink), send);
      if (sink === "nats_cross_cell_link") {
        expect(result).toMatchObject({ ok: false, code: "cross_cell_forbidden" });
        expect(send).toHaveBeenCalledTimes(0);
      } else {
        expect(result).toEqual({ ok: true, value: 123 });
        expect(send).toHaveBeenCalledTimes(1);
      }
    });
  });
}

it("resolves identical team names independently and requires the exact authenticated scope", async () => {
  const registry = createPlacementRegistry();
  const other = {
    ...home,
    tenantId: "tenant-b",
    cellId: "cell-us",
    region: "us",
    allowedRegions: ["us"],
  };
  registry.set(home);
  registry.set(other);
  const guard = createPlacementGuard(registry);
  expect(await guard.resolve(other)).toEqual(other);
  expect(await guard.resolve(scope)).toEqual(home);
  expect(await guard.resolve({ tenantId: home.tenantId })).toBeUndefined();
  const send = vi.fn();
  expect(await guardSinkCall(registry, other, target("worker"), send)).toMatchObject({
    ok: false,
    code: "missing_placement",
  });
  expect(send).toHaveBeenCalledTimes(0);
});

it("fences worker claims and heartbeats across suspension and recovery", async () => {
  const registry = createPlacementRegistry();
  registry.set(home);
  registry.suspendCell(home.cellId);
  const send = vi.fn();
  expect(await guardSinkCall(registry, scope, target("worker"), send)).toMatchObject({
    code: "cell_suspended",
  });
  expect(registry.set({ ...home, generation: 4 })).toBe(true);
  registry.resumeCell(home.cellId);
  expect(registry.set({ ...home, generation: 5 })).toBe(true);
  expect(registry.set({ ...home, status: "migrating", generation: 5 })).toBe(false);
  expect(registry.set(home)).toBe(false);
  expect(await guardSinkCall(registry, scope, target("worker"), send)).toMatchObject({
    code: "stale_generation",
  });
  expect(send).toHaveBeenCalledTimes(0);
});

it("denies failover and backup restore to an allowed but non-home region", async () => {
  const registry = createPlacementRegistry();
  registry.set({ ...home, allowedRegions: ["eu", "us"] });
  const send = vi.fn();
  for (const sink of ["database", "blob_store"] as const)
    expect(
      await guardSinkCall(registry, scope, target(sink, { ...fence, region: "us" }), send),
    ).toMatchObject({ code: "region_mismatch" });
  expect(send).toHaveBeenCalledTimes(0);
});

it("sends only validated push data and rejects content fields", async () => {
  const registry = createPlacementRegistry();
  registry.set(home);
  const send = vi.fn();
  for (const key of ["repo", "diff", "title", "secret", "email"]) {
    const payload = { ...push, [key]: "private" };
    expect(() => assertOpaquePushPayload(payload)).toThrow();
    expect(
      await guardSinkCall(registry, scope, { sink: "push_delivery", fence, payload }, send),
    ).toMatchObject({ ok: false, code: "invalid_push_payload" });
  }
  expect(send).toHaveBeenCalledTimes(0);
  await guardSinkCall(registry, scope, { sink: "push_delivery", fence, payload: push }, send);
  expect(send).toHaveBeenCalledWith(fence, push);
});

it("never dispatches with any differing fence coordinate", async () => {
  const registry = createPlacementRegistry();
  registry.set(home);
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...sinkKinds),
      fc.record({
        tenantId: fc.oneof(fc.constant(fence.tenantId), fc.string()),
        cellId: fc.oneof(fc.constant(fence.cellId), fc.string()),
        region: fc.oneof(fc.constant(fence.region), fc.string()),
        generation: fc.oneof(fc.constant(fence.generation), fc.integer()),
      }),
      async (sink, endpoint) => {
        fc.pre(
          Object.entries(fence).some(
            ([key, value]) => endpoint[key as keyof PlacementFence] !== value,
          ),
        );
        const send = vi.fn();
        expect((await guardSinkCall(registry, scope, target(sink, endpoint), send)).ok).toBe(false);
        expect(send).toHaveBeenCalledTimes(0);
      },
    ),
  );
});

it("immediately retires the old route when the new home cell is offline", async () => {
  const registry = createPlacementRegistry();
  registry.set(home);
  registry.suspendCell("cell-us");
  const next = { ...home, cellId: "cell-us", region: "us", allowedRegions: ["us"], generation: 4 };
  expect(registry.set(next)).toBe(true);
  const checker = createPlacementGuard(registry);
  expect(await checker.resolve(scope)).toEqual({ ...next, status: "suspended" });
  registry.resumeCell(next.cellId);
  const send = vi.fn();
  expect(await guardSinkCall(registry, scope, target("database"), send)).toMatchObject({
    code: "cell_suspended",
  });
  expect(send).toHaveBeenCalledTimes(0);
  expect(registry.set({ ...next, generation: 5 })).toBe(true);
  const request = {
    scope,
    sink: "database",
    targetCellId: next.cellId,
    targetRegion: next.region,
  } as const;
  expect(await checker.verify({ ...request, expectedGeneration: 4 })).toMatchObject({
    code: "stale_generation",
  });
  expect(await checker.verify(request)).toMatchObject({
    ok: true,
    fence: { generation: 5, tenantId: next.tenantId, cellId: next.cellId, region: next.region },
  });
});
