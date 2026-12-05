import { noCapabilities } from "@agentrail/sandbox";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { KubernetesSandboxProvider } from "../src/index.ts";
import type { InMemoryKubernetesApi } from "../src/simulator.ts";
import { fixture, spec, template } from "./fixture.ts";

const clusters: InMemoryKubernetesApi[] = [];
async function setup(count = 3, pool = template) {
  const f = await fixture(count, pool);
  clusters.push(f.api);
  return f;
}
afterEach(async () => {
  await Promise.all(clusters.splice(0).map((c) => c.close()));
});
sandboxConformance({ describe, it }, "Kubernetes simulator", async () => (await setup()).provider, {
  capabilities: { ...noCapabilities, fork: true, snapshots: true, warmPool: true },
  capabilityChecks: {
    warmPool: {
      async verify(box, provider) {
        expect((await provider.list()).map((r) => r.id)).toContain(box.id);
        expect(clusters[0]?.inventory().warm).toHaveLength(2);
      },
    },
    snapshots: {
      async verify(box, provider) {
        const value = Buffer.from("snapshot");
        await box.files.write("file", value);
        const snapshot = await box.snapshot?.();
        if (!snapshot) throw new Error("missing snapshot");
        await box.destroy();
        const restored = await provider.create({ ...spec, snapshot });
        expect(Buffer.from(await restored.files.read("file"))).toEqual(value);
        await restored.destroy();
      },
    },
    fork: {
      async verify(box) {
        await box.files.write("base", Buffer.from("parent"));
        const [a, b] = (await box.fork?.(2)) ?? [];
        if (!a || !b) throw new Error("missing children");
        await box.destroy();
        await a.files.write("base", Buffer.from("a"));
        expect(Buffer.from(await b.files.read("base")).toString()).toBe("parent");
        await b.files.write("base", Buffer.from("b"));
        expect(Buffer.from(await a.files.read("base")).toString()).toBe("a");
        await Promise.all([a.destroy(), b.destroy()]);
      },
    },
  },
});

it("consumes a neutral pod once and revokes before reusing its IP", async () => {
  const f = await setup(1);
  const original = f.api.inventory().warm[0];
  expect(JSON.stringify(original)).not.toContain(f.options.scope.tenantId);
  const lease = f.issue();
  const provider = new KubernetesSandboxProvider({ ...f.options, nextLease: async () => lease });
  const results = await Promise.allSettled([provider.create(spec), provider.create(spec)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(f.api.inventory().claims[0]?.podUid).toBe(original?.podUid);
  f.live.clear();
  await provider.reap();
  expect(f.api.inventory()).toEqual({ warm: [], claims: [] });
  await f.api.warm(1);
  const next = f.api.inventory().warm[0];
  expect(next?.podUid).not.toBe(original?.podUid);
  expect(next?.podIp).toBe(original?.podIp);
  await expect(provider.create(spec)).rejects.toThrow();
  const empty = await f.provider.create(spec);
  expect(await empty.files.list(".")).toEqual([]);
});

it("checks current placement before consuming stock, including restores", async () => {
  const f = await setup();
  const source = await f.provider.create(spec);
  const snapshot = await source.snapshot?.();
  if (!snapshot || !f.current.value) throw new Error("missing fixture");
  const placement = f.current.value;
  for (const value of [
    undefined,
    { ...placement, generation: 3 },
    { ...placement, region: "east" },
    { ...placement, cellId: "west-b" },
  ]) {
    f.current.value = value;
    await expect(f.provider.create({ ...spec, snapshot })).rejects.toThrow();
    expect(f.api.inventory().warm).toHaveLength(2);
  }
  f.current.value = { ...placement, tenantId: "other" };
  const foreign = new KubernetesSandboxProvider({
    ...f.options,
    scope: { tenantId: "other" },
    nextLease: async () => {
      const lease = { ...f.issue(), tenantId: "other" };
      f.live.set(lease.leaseId, lease);
      return lease;
    },
  });
  await expect(foreign.create({ ...spec, snapshot })).rejects.toThrow("owner");
  expect(f.api.template.cellId).toBe(template.cellId);
  expect(f.api.inventory().warm).toHaveLength(2);
});

it("keeps per-cell stock and snapshot storage independent", async () => {
  const west = await setup(2);
  const east = await setup(1, {
    ...template,
    namespace: "sandbox-east",
    cellId: "east-a",
    region: "east",
  });
  const box = await west.provider.create(spec);
  const ref = await box.snapshot?.();
  if (!ref) throw new Error("missing snapshot");
  await expect(east.provider.create({ ...spec, snapshot: ref })).rejects.toThrow();
  const eastStock = east.api.inventory().warm;
  expect(eastStock).toHaveLength(1);
  expect(eastStock[0]?.manifest.metadata.namespace).toBe("sandbox-east");
  expect(west.api.inventory().warm).toHaveLength(1);
});

it("creates independent PVCs from one immutable snapshot after quiescence", async () => {
  const f = await setup();
  const parent = await f.provider.create(spec);
  const job = await parent.exec(["sleep", "30"]);
  if (!parent.snapshot) throw new Error("missing snapshot driver");
  await expect(parent.snapshot()).rejects.toThrow("busy");
  await job.kill();
  await parent.files.write("value", Buffer.from("original"));
  const ref = await parent.snapshot();
  await parent.destroy();
  const [a, b] = await Promise.all([
    f.provider.create({ ...spec, snapshot: ref }),
    f.provider.create({ ...spec, snapshot: ref }),
  ]);
  const pvcs = f.api.inventory().claims.map((c) => c.pvc);
  expect(new Set(pvcs.map((p) => p.metadata.name)).size).toBe(2);
  for (const pvc of pvcs) expect(pvc.spec.dataSource?.name).toBe(ref.id);
  for (const clone of [a, b]) {
    expect(Buffer.from(await clone.files.read("value")).toString()).toBe("original");
    expect(await clone.snapshot?.()).toEqual(ref);
  }
  await a.files.write("value", Buffer.from("new"));
  expect(await a.snapshot?.()).not.toEqual(ref);
  expect(Buffer.from(await b.files.read("value")).toString()).toBe("original");
});

it("withholds snapshot and fork on an unqualified storage driver", async () => {
  const f = await setup(1);
  const api = {
    template: f.api.template,
    isolation: f.api.isolation,
    snapshotCloningQualified: false,
    list: f.api.list.bind(f.api),
    reap: f.api.reap.bind(f.api),
    reserve: f.api.reserve.bind(f.api),
  };
  const p = new KubernetesSandboxProvider({ ...f.options, api });
  expect(p.capabilities().snapshots).toBe(false);
  await expect(p.create({ ...spec, snapshot: { id: "unknown" } })).rejects.toThrow("unqualified");
  const box = await p.create(spec);
  expect(box.snapshot).toBeUndefined();
  expect(box.fork).toBeUndefined();
});
