import { randomUUID } from "node:crypto";
import type { CellPlacement, PlacementChecker } from "@agentrail/residency/contract";
import { createLocalProvider } from "@agentrail/sandbox/local";
import {
  CellRelay,
  KubernetesSandboxProvider,
  type Lease,
  type PoolTemplate,
  type RelayService,
} from "../src/index.ts";
import { InMemoryKubernetesApi } from "../src/simulator.ts";

export const template: PoolTemplate = {
  namespace: "sandbox-west",
  cellId: "west-a",
  region: "west",
  runtimeClassName: "gvisor",
  image: "test/workload@sha256:" + "a".repeat(64),
  forwarderImage: "test/bytes@sha256:" + "b".repeat(64),
  relayIp: "10.96.0.10",
  relayPort: 8443,
};
export const canary = "test-canary-secret-relay-only";
export const spec = { ttlMs: 120000 };
export async function fixture(count = 3, pool = template) {
  const tenantId = "customer-1";
  const placement: CellPlacement = {
    tenantId,
    cellId: pool.cellId,
    region: pool.region,
    generation: 2,
    status: "active",
    allowedRegions: [pool.region],
    updatedAt: "2026-12-05T00:00:00Z",
  };
  const current = { value: placement as CellPlacement | undefined };
  const checker: PlacementChecker = {
    resolve: async () => current.value,
    verify: async (input) => {
      const p = current.value;
      if (
        !p ||
        input.scope.tenantId !== p.tenantId ||
        input.targetCellId !== p.cellId ||
        input.targetRegion !== p.region ||
        input.expectedGeneration !== p.generation ||
        p.status !== "active"
      )
        return {
          ok: false,
          code: "stale_generation",
          reason: "placement rejected",
          sink: "worker",
        };
      return { ok: true, placement: p, fence: p };
    },
  };
  const live = new Map<string, Lease>();
  const authority = {
    live: (lease: Lease) => JSON.stringify(live.get(lease.leaseId)) === JSON.stringify(lease),
    permits: (_lease: Lease, service: RelayService) => service === "git",
  };
  const received: string[] = [];
  const relay = new CellRelay({
    antiSpoofing: true,
    authority,
    placement: checker,
    endpoints: { model: pool, mcp: pool },
    scopedGrant: (lease, service) =>
      lease.tenantId === tenantId && service === "git" ? canary : undefined,
    upstream: (_service, _lease, grant) => {
      received.push(grant);
    },
  });
  const driver = createLocalProvider();
  const api = new InMemoryKubernetesApi({
    template: pool,
    capacity: 5,
    snapshotCloningQualified: true,
    relay,
    authority,
    mountSnapshot: async (archive) => {
      const mount = await driver.create({ ttlMs: 2147483647 });
      try {
        await mount.files.putTar(".", archive);
        return mount;
      } catch (error) {
        await mount.destroy();
        throw error;
      }
    },
    startPod: () => driver.create({ ttlMs: 2147483647 }),
  });
  function issue() {
    const lease = {
      tenantId,
      cellId: pool.cellId,
      region: pool.region,
      generation: 2,
      leaseId: randomUUID(),
      runId: randomUUID(),
    };
    live.set(lease.leaseId, lease);
    return lease;
  }
  const options = { api, scope: { tenantId }, placement: checker, nextLease: async () => issue() };
  const provider = new KubernetesSandboxProvider(options);
  await api.warm(count);
  return { provider, api, live, issue, options, relay, received, current };
}
