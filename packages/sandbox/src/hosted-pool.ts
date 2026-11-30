import { E2BSandboxProvider } from "./e2b.ts";
import type { HttpTransport } from "./e2b-process.ts";
import {
  type Capability,
  type Labels,
  type Sandbox,
  SandboxError,
  type SandboxProvider,
  type SandboxSpec,
} from "./index.ts";
import { VercelSandboxProvider } from "./vercel.ts";

export type TeamScope = { tenantId: string; teamId: string };
export type ComputeOrigin = "hosted" | "byo_worker" | "byo_account";
type Cloud = "e2b" | "vercel";
export type Placement = TeamScope & {
  leaseId: string;
  attemptId: string;
  epoch: number;
  pool: string;
  accountRef: string;
  provider: Cloud | "worker";
  computeOrigin: ComputeOrigin;
  createdAt: number;
  expiresAt: number;
  sandboxId?: string;
  /** A create was issued and may still produce a resource. */
  createPending?: boolean;
  reconcileCreate?: boolean;
  deviceKey?: string;
  state: "reserved" | "active" | "cleanup" | "released";
};
export interface PlacementStore {
  /** Serializable tenant-wide transaction. Commit the changed rows before resolving. */
  transaction<T>(tenantId: string, update: (rows: Placement[]) => Promise<T>): Promise<T>;
}
export type PlacementQuota = {
  tenantConcurrent: number;
  teamConcurrent: number;
  maxTtlMs: number;
  remainingSeconds: number;
};
export function reserveQuota(
  rows: readonly Placement[],
  scope: TeamScope,
  quota: PlacementQuota,
  ttlMs: number,
) {
  if (
    ![quota.tenantConcurrent, quota.teamConcurrent, quota.remainingSeconds, quota.maxTtlMs].every(
      (v) => Number.isSafeInteger(v) && v >= 0,
    ) ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0
  )
    throw new SandboxError("invalid", "Invalid placement quota");
  const active = rows.filter((r) => r.tenantId === scope.tenantId && r.state !== "released");
  const ttl = Math.min(ttlMs, quota.maxTtlMs);
  const committed = active.reduce(
    (sum, r) => sum + Math.ceil(Math.max(0, r.expiresAt - r.createdAt) / 1000),
    0,
  );
  if (
    ttl <= 0 ||
    active.length >= quota.tenantConcurrent ||
    active.filter((r) => r.teamId === scope.teamId).length >= quota.teamConcurrent ||
    committed + Math.ceil(ttl / 1000) > quota.remainingSeconds
  )
    throw new SandboxError("limit", "Placement quota exhausted");
  return ttl;
}
/** Platform compute meter quantity. BYO rows retain their own elapsed-usage dimension. */
export function platformComputeMs(origin: ComputeOrigin, elapsedMs: number) {
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0)
    throw new SandboxError("invalid", "Invalid placement duration");
  return origin === "hosted" ? elapsedMs : 0;
}
export function sameScope(a: TeamScope, b: TeamScope) {
  return a.tenantId === b.tenantId && a.teamId === b.teamId;
}
export type CloudClient = SandboxProvider & { destroyById(id: string): Promise<void> };
export type AccountBinding = TeamScope & { accountRef: string; credentialRef: string } & (
    | { provider: "e2b" }
    | { provider: "vercel"; projectId: string; providerTeamId: string; region?: string }
  );
export async function openByoAccount(
  scope: TeamScope,
  supplied: AccountBinding,
  open: (context: AccountBinding) => Promise<string>,
  fetch: HttpTransport = globalThis.fetch,
): Promise<CloudClient> {
  const binding = structuredClone(supplied);
  if (
    !sameScope(scope, binding) ||
    !binding.credentialRef ||
    !binding.accountRef ||
    ["baseUrl", "baseURL", "endpoint", "apiUrl"].some((k) => k in binding)
  )
    throw new SandboxError("invalid", "Invalid scoped provider account");
  try {
    const token = await open(structuredClone(binding));
    if (!token?.trim()) throw Error();
    return binding.provider === "e2b"
      ? new E2BSandboxProvider({ apiKey: token, fetch })
      : new VercelSandboxProvider({
          token,
          projectId: binding.projectId,
          teamId: binding.providerTeamId,
          ...(binding.region ? { region: binding.region } : {}),
          fetch,
        });
  } catch {
    throw new SandboxError("unavailable", "Provider account unavailable");
  }
}
export type PoolAccount = {
  accountRef: string;
  provider: Cloud;
  computeOrigin: "hosted" | "byo_account";
  scope?: TeamScope;
  pools: readonly string[];
  priority: number;
  region: string;
  allowedImages: readonly string[];
  allowedSnapshots?: (scope: TeamScope, id: string) => boolean;
  maxConcurrentPerTeam?: number;
  open(scope: TeamScope): Promise<CloudClient>;
};
/** A coordinator decision with the runner, region and provider allowlist resolved from team policy. */
export type CloudRequest = TeamScope & {
  attemptId: string;
  leaseId: string;
  epoch: number;
  pool: string;
  computeOrigin: "hosted" | "byo_account";
  accountRef?: string;
  region?: string;
  providers: readonly Cloud[];
  capabilities?: readonly Capability[];
  spec: SandboxSpec;
};
function tags(p: Placement): Labels {
  return {
    "ar.tenant": p.tenantId,
    "ar.team": p.teamId,
    "ar.lease": p.leaseId,
    "ar.epoch": String(p.epoch),
    "ar.attempt": p.attemptId,
    "ar.account": p.accountRef,
    "ar.origin": p.computeOrigin,
  };
}
export function hostedPool(options: {
  store: PlacementStore;
  accounts: readonly PoolAccount[];
  settleDelayMs?: number;
  settleAttempts?: number;
  quota(scope: TeamScope): Promise<PlacementQuota>;
  now?: () => number;
  /** Re-read coordinator fence, budget and account authorization at each handover. */
  authorized: (placement: Placement) => Promise<boolean>;
  /** Invoked after verified destruction or absence. A retry may redeliver the same lease. */
  settle: (placement: Placement) => Promise<void>;
}) {
  const { store } = options,
    now = options.now ?? Date.now;
  const attempts = options.settleAttempts ?? 4,
    delay = options.settleDelayMs ?? 250;
  if (
    !Number.isSafeInteger(attempts) ||
    attempts < 2 ||
    attempts > 100 ||
    !Number.isSafeInteger(delay) ||
    delay < 0 ||
    delay > 60_000
  )
    throw new SandboxError("invalid", "Invalid reconciliation window");
  const handles = new Map<string, Sandbox>();
  const key = (p: Placement) => JSON.stringify([p.tenantId, p.teamId, p.leaseId]);
  function bound(a: PoolAccount, p: Pick<Placement, "tenantId" | "teamId" | "computeOrigin">) {
    return (
      a.computeOrigin === p.computeOrigin &&
      (a.scope ? sameScope(a.scope, p) : a.computeOrigin === "hosted")
    );
  }
  function account(p: Placement) {
    const found = options.accounts.filter(
      (a) => bound(a, p) && a.accountRef === p.accountRef && a.provider === p.provider,
    );
    if (found.length !== 1 || !found[0])
      throw new SandboxError("unavailable", "Cannot resolve recorded account");
    return found[0];
  }
  async function resolve(p: Placement) {
    const client = await account(p).open({ tenantId: p.tenantId, teamId: p.teamId });
    if (client.id !== p.provider) throw new SandboxError("invalid", "Provider binding mismatch");
    return client;
  }
  async function destroy(p: Placement, client: CloudClient) {
    const labels = tags(p);
    const lookup = async () =>
      (await client.list(labels)).filter((r) =>
        Object.entries(labels).every(([k, v]) => Object.hasOwn(r.labels, k) && r.labels[k] === v),
      );
    let matched = await lookup();
    for (let i = 1; p.reconcileCreate && !matched.length && i < attempts; i++) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      matched = await lookup();
    }
    if (matched.length > 1 || matched.some((r) => p.sandboxId && r.id !== p.sandboxId))
      throw new SandboxError("invalid", "Ambiguous placement requires operator review");
    if (matched[0]) {
      const handle = handles.get(key(p));
      if (handle && handle.id === matched[0].id) await handle.destroy();
      else await client.destroyById(matched[0].id);
    } else if (p.sandboxId && (await client.list()).some((r) => r.id === p.sandboxId))
      throw new SandboxError("invalid", "Resource labels require operator review");
    handles.delete(key(p));
  }
  const transaction = <T>(p: TeamScope, apply: (rows: Placement[]) => Promise<T>) =>
    store.transaction(p.tenantId, apply);
  async function release(scope: TeamScope, leaseId: string) {
    const row = (rows: Placement[]) =>
      rows.find(
        (p) =>
          sameScope(p, scope) &&
          p.leaseId === leaseId &&
          p.provider !== "worker" &&
          p.state !== "released",
      );
    const pending = await transaction(scope, async (rows) => {
      const p = row(rows);
      if (p) {
        p.state = "cleanup";
        return { ...p };
      }
    });
    if (!pending) return;
    if (pending.createPending || pending.reconcileCreate || pending.sandboxId)
      await destroy(pending, await resolve(pending));
    // Another process can cancel while create is still awaiting its response.
    // Keep the quota and marker until that caller acknowledges or the VM's TTL lapses.
    if (pending.createPending && now() < pending.expiresAt) return;
    await options.settle(pending);
    await transaction(scope, async (rows) => {
      const p = row(rows);
      if (p) p.state = "released";
    });
  }
  async function reap(
    scope: TeamScope,
    trigger: { epoch?: number; accountRef?: string; leaseId?: string } = {},
  ) {
    const leases = await transaction(scope, async (rows) =>
      rows
        .filter(
          (p) =>
            sameScope(p, scope) &&
            p.provider !== "worker" &&
            p.state !== "released" &&
            (p.state === "cleanup" ||
              p.expiresAt <= now() ||
              (trigger.epoch !== undefined && p.epoch < trigger.epoch) ||
              p.accountRef === trigger.accountRef ||
              p.leaseId === trigger.leaseId),
        )
        .map((p) => {
          p.state = "cleanup";
          return p.leaseId;
        }),
    );
    const results = await Promise.allSettled(leases.map((id) => release(scope, id)));
    if (results.some((r) => r.status === "rejected"))
      throw new SandboxError("unavailable", "Placement cleanup pending");
    const review: { accountRef: string; provider: Cloud; sandboxId: string }[] = [];
    for (const a of options.accounts) {
      if (a.scope && !sameScope(a.scope, scope)) continue;
      const client = await a.open(scope);
      if (client.id !== a.provider) throw new SandboxError("invalid", "Provider binding mismatch");
      const resources = await client.list({ "ar.tenant": scope.tenantId, "ar.team": scope.teamId });
      await transaction(scope, async (rows) => {
        for (const resource of resources) {
          if (
            resource.labels["ar.tenant"] !== scope.tenantId ||
            resource.labels["ar.team"] !== scope.teamId
          )
            continue;
          if (
            !rows.some(
              (p) =>
                sameScope(p, scope) &&
                p.state !== "released" &&
                p.accountRef === a.accountRef &&
                p.provider === a.provider &&
                (!p.sandboxId || p.sandboxId === resource.id) &&
                Object.entries(tags(p)).every(([k, v]) => resource.labels[k] === v),
            )
          )
            review.push({ accountRef: a.accountRef, provider: a.provider, sandboxId: resource.id });
        }
      });
    }
    return review;
  }
  async function reserve(request: CloudRequest) {
    const r = structuredClone(request);
    if (
      !r.leaseId ||
      !r.attemptId ||
      !r.tenantId ||
      !r.teamId ||
      !Number.isSafeInteger(r.epoch) ||
      r.epoch < 0 ||
      (r.computeOrigin === "byo_account" && !r.accountRef)
    )
      throw new SandboxError("invalid", "Invalid placement request");
    if (
      r.computeOrigin === "byo_account" &&
      options.accounts.filter((a) => bound(a, r) && a.accountRef === r.accountRef).length !== 1
    )
      throw new SandboxError("invalid", "Expected one scoped BYO account");
    const candidates = options.accounts
      .filter(
        (a) =>
          bound(a, r) &&
          a.pools.includes(r.pool) &&
          r.providers.includes(a.provider) &&
          (!r.accountRef || r.accountRef === a.accountRef) &&
          (!r.region || a.region === r.region) &&
          (!r.spec.snapshot || a.allowedSnapshots?.(r, r.spec.snapshot.id)) &&
          (!r.spec.image || a.allowedImages.includes(r.spec.image)),
      )
      .sort((a, b) => a.priority - b.priority);
    const primary = candidates[0];
    if (!primary) throw new SandboxError("unavailable", "No eligible cloud account");
    const quota = await options.quota({ tenantId: r.tenantId, teamId: r.teamId });
    const intent = await transaction(r, async (rows) => {
      if (
        rows.some(
          (p) => sameScope(p, r) && (p.attemptId === r.attemptId || p.leaseId === r.leaseId),
        )
      )
        throw new SandboxError("invalid", "Attempt already reserved");
      const createdAt = now();
      const ttl = reserveQuota(rows, r, quota, r.spec.ttlMs);
      const p: Placement = {
        tenantId: r.tenantId,
        teamId: r.teamId,
        attemptId: r.attemptId,
        leaseId: r.leaseId,
        epoch: r.epoch,
        pool: r.pool,
        accountRef: primary.accountRef,
        provider: primary.provider,
        computeOrigin: r.computeOrigin,
        createdAt,
        expiresAt: createdAt + ttl,
        state: "reserved",
      };
      rows.push(p);
      return { ...p };
    });
    function lookup(rows: Placement[]) {
      const p = rows.find((p) => sameScope(p, intent) && p.leaseId === intent.leaseId);
      if (p?.state !== "reserved" || p.expiresAt <= now())
        throw new SandboxError("closed", "Placement expired");
      return p;
    }
    try {
      for (const a of candidates) {
        const candidate = { ...intent, accountRef: a.accountRef, provider: a.provider };
        if (!(await options.authorized(candidate)))
          throw new SandboxError("closed", "Placement revoked");
        let client: CloudClient;
        try {
          client = await resolve(candidate);
          // A failed preflight has issued no create. During a full API outage
          // this permits failover without guessing whether an allocation exists.
          await client.list(tags(candidate));
        } catch (error) {
          // Account opening and inventory are read-only.
          if (error instanceof SandboxError && error.code === "unavailable") continue;
          throw error;
        }
        if (r.capabilities?.some((cap) => !client.capabilities()[cap])) continue;
        const issued = await transaction(r, async (rows) => {
          const p = lookup(rows);
          if (
            a.maxConcurrentPerTeam !== undefined &&
            rows.filter(
              (row) =>
                row !== p &&
                sameScope(row, p) &&
                row.provider === a.provider &&
                row.accountRef === a.accountRef &&
                row.state !== "released",
            ).length >= a.maxConcurrentPerTeam
          )
            return false;
          p.accountRef = a.accountRef;
          p.provider = a.provider;
          p.createPending = true;
          return true;
        });
        if (!issued) continue;
        let sandbox: Sandbox;
        try {
          sandbox = await client.create({
            ...r.spec,
            ttlMs: candidate.expiresAt - now(),
            labels: { ...r.spec.labels, ...tags(candidate) },
          });
        } catch (error) {
          // Resolve even a lost response in the *issuing* account before moving its marker.
          await transaction(r, async (rows) => {
            const p = rows.find((p) => sameScope(p, r) && p.leaseId === r.leaseId);
            if (p) {
              delete p.createPending;
              p.reconcileCreate = true;
            }
          });
          await destroy({ ...candidate, reconcileCreate: true }, client);
          await transaction(r, async (rows) => {
            const p = rows.find((p) => sameScope(p, r) && p.leaseId === r.leaseId);
            if (p) delete p.reconcileCreate;
          });
          if (
            error instanceof SandboxError &&
            (error.code === "unavailable" || error.code === "unsupported")
          )
            continue;
          throw error;
        }
        handles.set(key(candidate), sandbox);
        const active = await transaction(r, async (rows) => {
          const p = rows.find((p) => sameScope(p, r) && p.leaseId === r.leaseId);
          if (!p || p.state === "released") return;
          p.sandboxId = sandbox.id;
          delete p.createPending;
          if (p.state !== "reserved" || p.expiresAt <= now()) return;
          p.state = "active";
          return { ...p };
        });
        if (!active) {
          await destroy({ ...candidate, sandboxId: sandbox.id }, client);
          throw new SandboxError("closed", "Placement ended during allocation");
        }
        if (!(await options.authorized(active)))
          throw new SandboxError("closed", "Placement revoked");
        const live = await transaction(r, async (rows) =>
          rows.some(
            (p) =>
              sameScope(p, r) &&
              p.leaseId === r.leaseId &&
              p.state === "active" &&
              p.expiresAt > now(),
          ),
        );
        if (!live) throw new SandboxError("closed", "Placement ended during allocation");
        return { placement: active, sandbox };
      }
      throw new SandboxError("unavailable", "Eligible cloud accounts exhausted");
    } catch (error) {
      await release(r, r.leaseId);
      throw error;
    }
  }
  return { reserve, release, reap };
}
