import { createScimEngine, type ScimRequest } from "./index.ts";
import type { Revocation, ScimFact, ScimScope, ScimSnapshot } from "./model.ts";

export interface ScimTenantState extends ScimSnapshot {
  facts: ScimFact[];
  outbox: Revocation[];
}
/** Serialize per tenant and commit snapshot, journal and outbox atomically on success. */
export interface AsyncScimStore {
  transaction<T>(tenantId: string, work: (state: ScimTenantState) => T): Promise<T>;
}
export function createAsyncScimEngine(options: {
  store: AsyncScimStore;
  authenticate: (bearer: string) => ScimScope | undefined;
}) {
  const listeners = new Set<(event: Revocation) => void | Promise<void>>();
  // A successful subscriber need not repeat its work when a sibling fails.
  // After process loss consumers deduplicate by tenant, principal and generation.
  const delivered = new WeakMap<(event: Revocation) => void | Promise<void>, Map<string, string>>();
  const drains = new Map<string, Promise<void>>();
  async function drain(tenantId: string) {
    const existing = drains.get(tenantId);
    if (existing) {
      await existing;
      return drain(tenantId);
    }
    const run = async () => {
      while (listeners.size) {
        const event = await options.store.transaction(tenantId, (s) => s.outbox[0]);
        if (!event) break;
        const results = await Promise.allSettled(
          [...listeners].map(async (fn) => {
            const seen = delivered.get(fn) ?? new Map<string, string>();
            if (seen.get(tenantId) === event.resourceVersion) return;
            await fn({ ...event });
            seen.set(tenantId, event.resourceVersion);
            delivered.set(fn, seen);
          }),
        );
        if (results.some((r) => r.status === "rejected"))
          throw Error("SCIM revocation notification pending");
        await options.store.transaction(tenantId, (s) => {
          if (s.outbox[0]?.resourceVersion === event.resourceVersion) s.outbox.shift();
        });
      }
    };
    const job = run();
    drains.set(tenantId, job);
    try {
      await job;
    } finally {
      drains.delete(tenantId);
    }
  }
  return {
    drain,
    onUserRevoked(fn: (event: Revocation) => void | Promise<void>) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    async handle(bearer: string, req: ScimRequest) {
      const scope = options.authenticate(bearer);
      if (!scope?.tenantId || !scope.connectionId)
        return {
          status: 401,
          body: {
            schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
            status: "401",
            detail: "Invalid provisioning credential",
          },
        };
      const result = await options.store.transaction(scope.tenantId, (state) => {
        const engine = createScimEngine({
          authenticate: () => scope,
          store: {
            read: () => state,
            commit(_tenant, rev, changes, facts) {
              if (rev !== state.revision) return false;
              const entries = new Map(state.entries.map((e) => [e.resource.id, e]));
              for (const e of changes) entries.set(e.resource.id, e);
              state.entries = [...entries.values()];
              state.revision++;
              state.facts.push(...facts);
              for (const f of facts)
                if (f.type === "directory.revocation_bumped") state.outbox.push(f.payload);
              return true;
            },
          },
        });
        return engine.handle(bearer, req);
      });
      await drain(scope.tenantId);
      return result;
    },
  };
}
