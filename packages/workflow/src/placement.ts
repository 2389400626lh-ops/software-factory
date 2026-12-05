import { createHash, randomBytes } from "node:crypto";
import type { BenchPlacement } from "@agentrail/gates";
import { parseDuration } from "@agentrail/gates";
import {
  type Placement,
  type PlacementQuota,
  type PlacementStore,
  reserveQuota,
  sameScope,
  type TeamScope,
} from "@agentrail/sandbox/hosted-pool";
import type { EventStore, StoreTransaction } from "@agentrail/store";

export type { Placement, PlacementQuota, TeamScope };
export { reserveQuota };

const placementKey = (tenantId: string) => JSON.stringify(["hosted-placements", tenantId]);
async function withRows<T>(
  tx: StoreTransaction,
  tenantId: string,
  update: (rows: Placement[]) => Promise<T>,
) {
  const key = placementKey(tenantId);
  const rows: Placement[] = JSON.parse((await tx.get("lease", key)) ?? "[]");
  const result = await update(rows);
  // Keep a bounded replay window for duplicate attempts. Unsettled rows always
  // count against quota and must survive until cleanup completes.
  const released = rows.filter((row) => row.state === "released");
  const expired = new Set(released.slice(0, Math.max(0, released.length - 1024)));
  await tx.put("lease", key, JSON.stringify(rows.filter((row) => !expired.has(row))));
  return result;
}
/** Use the shared coordinator store so concurrent teams reserve against one tenant limit. */
export interface TenantPlacementBacking {
  transaction<T>(tenantId: string, apply: (tx: StoreTransaction) => Promise<T>): Promise<T>;
}
export function placementStore(
  store: EventStore,
  tenantBacking?: TenantPlacementBacking,
): PlacementStore {
  return {
    transaction: (tenantId, update) => {
      const apply = (tx: StoreTransaction) => withRows(tx, tenantId, update);
      return tenantBacking ? tenantBacking.transaction(tenantId, apply) : store.transaction(apply);
    },
  };
}
type Device = { node: string; key: string };
type HttpsPeer = Device & { transport: "https" };
type WorkerGrant = { role: "worker"; pools: string[]; tags: string[] };
type Enrollment = {
  generation: string | null;
  scope: TeamScope;
  device: Device;
  grant: WorkerGrant;
  expiresAt: number;
};
type Assignment = TeamScope & {
  epoch: number;
  leaseId: string;
  attemptId: string;
  pool: string;
  tags: string[];
  ttlMs: number;
};
const tokenKey = (token: string) =>
  JSON.stringify(["worker-enrollment", createHash("sha256").update(token).digest("hex")]);
const deviceKey = (scope: TeamScope, node: string) =>
  JSON.stringify(["worker-device", scope.tenantId, scope.teamId, node]);
const generationKey = (scope: TeamScope, device: Device) =>
  JSON.stringify(["worker-generation", scope.tenantId, scope.teamId, device.node, device.key]);
function denied(): never {
  throw Object.assign(new Error("Worker placement authorization denied"), {
    name: "DeviceRefusal",
  });
}
function relayGrant(p: Placement) {
  if (!p.deviceKey || p.provider !== "worker") return denied();
  return {
    id: "dp:" + p.leaseId,
    peerId: p.deviceKey,
    device: { node: p.accountRef, key: p.deviceKey },
    expiresAt: p.expiresAt,
    maxExpiresAt: p.expiresAt,
  };
}
export function workerPlacements(options: {
  store: EventStore;
  tenantBacking?: TenantPlacementBacking;
  now?: () => number;
  quota(scope: TeamScope): Promise<PlacementQuota>;
  /** Verify the live workflow lease and coordinator epoch before handover or reconnect. */
  authorized: (placement: Placement) => Promise<boolean>;
  /** Wave 2 data-plane operations, routed to this team's dedicated HTTPS listener. */
  install: (scope: TeamScope, grant: ReturnType<typeof relayGrant>) => Promise<void>;
  confirms: (scope: TeamScope, grant: ReturnType<typeof relayGrant>) => Promise<boolean>;
  revoke: (scope: TeamScope, grant: ReturnType<typeof relayGrant>) => Promise<void>;
  settle: (placement: Placement) => Promise<void>;
}) {
  const { store } = options,
    now = options.now ?? Date.now;
  // Device enrollment, revocation and reservations must share one transaction.
  const transaction = <T>(scope: TeamScope, apply: (tx: StoreTransaction) => Promise<T>) =>
    options.tenantBacking
      ? options.tenantBacking.transaction(scope.tenantId, apply)
      : store.transaction(apply);
  async function binding(
    tx: StoreTransaction,
    scope: TeamScope,
    peer: HttpsPeer,
  ): Promise<Enrollment> {
    const raw = await tx.get("lease", deviceKey(scope, peer.node));
    if (peer.transport !== "https" || !raw) return denied();
    const record: Enrollment | null = JSON.parse(raw);
    if (!record || !sameScope(record.scope, scope) || record.device.key !== peer.key)
      return denied();
    return record;
  }
  async function cleanup(scope: TeamScope, leases: readonly string[]) {
    const results = await Promise.allSettled(
      leases.map(async (lease) => {
        const pending = (rows: Placement[]) =>
          rows.find(
            (p) =>
              sameScope(p, scope) &&
              p.leaseId === lease &&
              p.provider === "worker" &&
              p.state === "cleanup",
          );
        const p = await transaction(scope, (tx) =>
          withRows(tx, scope.tenantId, async (rows) => pending(rows)),
        );
        if (!p) return;
        await options.revoke(scope, relayGrant(p));
        await options.settle({ ...p });
        await transaction(scope, (tx) =>
          withRows(tx, scope.tenantId, async (rows) => {
            const row = pending(rows);
            if (row) row.state = "released";
          }),
        );
      }),
    );
    if (results.some((r) => r.status === "rejected")) throw new Error("Worker cleanup pending");
  }
  async function reap(
    scope: TeamScope,
    trigger: { device?: Device; epoch?: number; leaseId?: string } = {},
  ) {
    const targets = await transaction(scope, async (tx) => {
      if (trigger.device) {
        await tx.put(
          "lease",
          generationKey(scope, trigger.device),
          JSON.stringify(randomBytes(16).toString("hex")),
        );
        const key = deviceKey(scope, trigger.device.node);
        const record: Enrollment | null = JSON.parse((await tx.get("lease", key)) ?? "null");
        if (record?.device.key === trigger.device.key) await tx.put("lease", key, "null");
      }
      return withRows(tx, scope.tenantId, async (rows) =>
        rows
          .filter(
            (p) =>
              sameScope(p, scope) &&
              p.provider === "worker" &&
              p.state !== "released" &&
              (p.state === "cleanup" ||
                p.expiresAt <= now() ||
                trigger.leaseId === p.leaseId ||
                (trigger.epoch !== undefined && p.epoch < trigger.epoch) ||
                (trigger.device?.key === p.deviceKey && trigger.device?.node === p.accountRef)),
          )
          .map((p) => {
            p.state = "cleanup";
            return p.leaseId;
          }),
      );
    });
    await cleanup(scope, targets);
  }
  /** Called only after the Wave 2 HTTPS signed join has verified device possession. */
  async function join(scope: TeamScope, peer: HttpsPeer, token: string) {
    await transaction(scope, async (tx) => {
      const e: Enrollment | null = JSON.parse((await tx.get("lease", tokenKey(token))) ?? "null");
      if (
        !e ||
        peer.transport !== "https" ||
        !sameScope(scope, e.scope) ||
        peer.key !== e.device.key ||
        peer.node !== e.device.node ||
        e.expiresAt <= now()
      )
        return denied();
      if (e.generation !== ((await tx.get("lease", generationKey(scope, peer))) ?? null))
        return denied();
      const key = deviceKey(scope, peer.node);
      const previous: Enrollment | null = JSON.parse((await tx.get("lease", key)) ?? "null");
      if (previous) return denied();
      await tx.put("lease", tokenKey(token), "null");
      await tx.put("lease", key, JSON.stringify(e));
    });
  }
  return {
    async issue(scope: TeamScope, device: Device, grant: WorkerGrant, expiresAt: number) {
      if (
        !scope.tenantId ||
        !scope.teamId ||
        !device.node ||
        !device.key ||
        grant.role !== "worker" ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= now()
      )
        return denied();
      const token = randomBytes(32).toString("base64url");
      await transaction(scope, async (tx) => {
        const generation = (await tx.get("lease", generationKey(scope, device))) ?? null;
        await tx.put(
          "lease",
          tokenKey(token),
          JSON.stringify({
            scope: { tenantId: scope.tenantId, teamId: scope.teamId },
            device: { key: device.key, node: device.node },
            grant,
            expiresAt,
            generation,
          }),
        );
      });
      return token;
    },
    join,
    /** DeviceMembership adapter for the existing HTTPS signed join, claim and retire routes. */
    membership(scope: TeamScope) {
      return {
        join: (device: Device, token: string) =>
          join(scope, { ...device, transport: "https" }, token),
        retire: (device: Device) => reap(scope, { device }),
        async grant(device: Device) {
          const raw = await transaction(scope, (tx) =>
            tx.get("lease", deviceKey(scope, device.node)),
          );
          const entry: Enrollment | null = JSON.parse(raw ?? "null");
          if (entry && sameScope(entry.scope, scope) && entry.device.key === device.key)
            return entry.grant;
        },
      };
    },
    async reserve(request: Assignment, peer: HttpsPeer) {
      const r = structuredClone(request);
      const quota = await options.quota({ tenantId: r.tenantId, teamId: r.teamId });
      const p = await transaction(r, async (tx) => {
        const { grant } = await binding(tx, r, peer);
        if (
          !grant.pools.includes(r.pool) ||
          !r.tags.every((t) => grant.tags.includes(t)) ||
          !r.leaseId ||
          !r.attemptId ||
          !Number.isSafeInteger(r.epoch) ||
          r.epoch < 0
        )
          return denied();
        return withRows(tx, r.tenantId, async (rows) => {
          if (
            rows.some(
              (p) => sameScope(p, r) && (r.leaseId === p.leaseId || r.attemptId === p.attemptId),
            )
          )
            return denied();
          const createdAt = now();
          const ttl = reserveQuota(rows, r, quota, r.ttlMs);
          const p: Placement = {
            tenantId: r.tenantId,
            teamId: r.teamId,
            computeOrigin: "byo_worker",
            provider: "worker",
            accountRef: peer.node,
            deviceKey: peer.key,
            leaseId: r.leaseId,
            epoch: r.epoch,
            pool: r.pool,
            attemptId: r.attemptId,
            createdAt,
            expiresAt: createdAt + ttl,
            state: "reserved",
          };
          rows.push(p);
          return p;
        });
      });
      try {
        if (!(await options.authorized(p)) || p.expiresAt <= now()) return denied();
        const grant = relayGrant(p);
        // The HTTPS plane tombstones revocations until maxExpiresAt, including a
        // revoke that races ahead of installation while enrollment is forgotten.
        await options.install(r, grant);
        if (!(await options.confirms(r, grant)) || !(await options.authorized(p))) return denied();
        return await transaction(r, async (tx) => {
          await binding(tx, r, peer);
          return withRows(tx, r.tenantId, async (rows) => {
            const row = rows.find((row) => sameScope(row, r) && row.leaseId === p.leaseId);
            if (row?.state !== "reserved" || row.expiresAt <= now()) return denied();
            row.state = "active";
            return { ...row };
          });
        });
      } catch (e) {
        await reap(r, { leaseId: p.leaseId });
        throw e;
      }
    },
    async reconnect(scope: TeamScope, peer: HttpsPeer, leaseId: string, epoch: number) {
      const current = () =>
        transaction(scope, async (tx) => {
          await binding(tx, scope, peer);
          return withRows(tx, scope.tenantId, async (rows) => {
            const p = rows.find(
              (p) =>
                sameScope(p, scope) &&
                p.leaseId === leaseId &&
                p.epoch === epoch &&
                p.state === "active" &&
                p.computeOrigin === "byo_worker" &&
                p.accountRef === peer.node &&
                p.deviceKey === peer.key,
            );
            if (!p || p.expiresAt <= now()) return denied();
            return { ...p };
          });
        });
      const p = await current();
      if (!(await options.authorized(p)) || !(await options.confirms(scope, relayGrant(p))))
        return denied();
      return current();
    },
    reap,
  };
}

/** The host row stays occupied through cleanup, including when cleanup fails. The runner's
 * reaper may release a crashed claim only after fencing its workload and cleaning the host. */
export function exclusiveBenchPlacement(
  store: EventStore,
  hosts: readonly {
    hostId: string;
    pool: string;
    cpuGovernor: string;
    /** Fence expired owners and verify the requested CPU controls before returning. */
    prepare(
      request: Parameters<BenchPlacement["acquire"]>[0] & { leaseId: string; expiresAt: string },
      signal: AbortSignal,
    ): Promise<void>;
    /** Idempotently fence and clean only this lease, including an interrupted prepare. */
    clean(leaseId: string): Promise<void>;
  }[],
  now: () => number = Date.now,
  /** Crash-recovery deadline. The host enforces idleTimeout while idle. */
  ttlMs = 60 * 60_000,
): BenchPlacement & { reap(): Promise<void> } {
  const hostKey = (hostId: string) => JSON.stringify(["bench-host", hostId]);
  async function clear(key: string, id: string) {
    await store.transaction(async (tx) => {
      const held = await tx.get("lease", key);
      if (held && JSON.parse(held).leaseId === id) await tx.put("lease", key, "");
    });
  }
  return {
    async reap() {
      for (const host of hosts) {
        const key = hostKey(host.hostId);
        const raw = await store.transaction((tx) => tx.get("lease", key));
        if (!raw) continue;
        const row = JSON.parse(raw) as { leaseId: string; expiresAt: string };
        if (Date.parse(row.expiresAt) > now()) continue;
        await host.clean(row.leaseId);
        await clear(key, row.leaseId);
      }
    },
    async acquire(request, signal) {
      const idle = parseDuration(request.idleTimeout);
      if (!idle || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647)
        return { ok: false, reason: "unsupported" };
      const eligible = hosts.filter(
        (h) => h.pool === request.pool && h.cpuGovernor === request.cpuGovernor,
      );
      if (!eligible.length) return { ok: false, reason: "unsupported" };
      const leaseId = randomBytes(16).toString("hex");
      const claim = await store.transaction(async (tx) => {
        for (const host of eligible) {
          const key = hostKey(host.hostId);
          if (await tx.get("lease", key)) continue;
          const expiresAt = new Date(now() + ttlMs).toISOString();
          await tx.put(
            "lease",
            key,
            JSON.stringify({ leaseId, expiresAt, passId: request.passId }),
          );
          return { host, key, expiresAt };
        }
      });
      if (!claim) return { ok: false, reason: "unavailable" };
      let releasePromise: Promise<void> | undefined;
      const release = () =>
        (releasePromise ??= (async () => {
          await claim.host.clean(leaseId);
          await clear(claim.key, leaseId);
        })().catch((error) => {
          releasePromise = undefined;
          throw error;
        }));
      try {
        signal.throwIfAborted();
        await claim.host.prepare({ ...request, leaseId, expiresAt: claim.expiresAt }, signal);
        signal.throwIfAborted();
      } catch {
        await release();
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        lease: {
          leaseId,
          runner: "bench",
          exclusive: true,
          hostId: claim.host.hostId,
          pool: request.pool,
          passId: request.passId,
          expiresAt: claim.expiresAt,
          release,
        },
      };
    },
  };
}
