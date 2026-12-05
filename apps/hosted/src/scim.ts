import {
  type AsyncScimStore,
  createAsyncScimEngine,
  createScimEngine,
  type ScimRequest,
  type ScimResource,
  type ScimResponse,
  type ScimSnapshot,
  type ScimTenantState,
} from "@agentrail/directory";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { body, fail, HttpError, type Role, roles, type Workspace } from "./model.ts";
import { hostedSinks } from "./placement.ts";

export type HostedScimOptions = Omit<Parameters<typeof createScimEngine>[0], "store"> & {
  store?: Parameters<typeof createScimEngine>[0]["store"];
  /** Trusted group bindings for this workspace and provisioning tenant. */
  groupBindings?: (
    workspace: Workspace,
    tenantId: string,
  ) => ReadonlyMap<string, Exclude<Role, "owner">>;
  /** Trusted, persistent account link. Never derive this from email or a request header. */
  principalFor(userId: string): { tenantId: string; scimId: string } | undefined;
};

function problem(status: number, detail: string) {
  return Response.json(
    { schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: String(status), detail },
    {
      status,
      headers: {
        "content-type": "application/scim+json",
        ...(status === 401 && { "www-authenticate": "Bearer" }),
      },
    },
  );
}
export function catalogScimStore(catalog: EventStore, sinks = hostedSinks()) {
  const snapshots = new Map<string, ScimSnapshot>();
  const key = (id: string) => "scim/tenant/" + id;
  function observe(id: string, state: ScimSnapshot) {
    if ((snapshots.get(id)?.revision ?? -1) <= state.revision)
      snapshots.set(id, { revision: state.revision, entries: state.entries });
  }
  async function load(tx: StoreTransaction, id: string): Promise<ScimTenantState> {
    const raw = await tx.get("checkpoint", key(id));
    return raw ? JSON.parse(raw) : { revision: 0, entries: [], facts: [], outbox: [] };
  }
  const store: AsyncScimStore = {
    async transaction(id, work) {
      const { result, state } = await sinks
        .store({ tenantId: id }, catalog)
        .transaction(async (tx) => {
          const state = await load(tx, id);
          const { revision } = state,
            pending = state.outbox.length;
          const result = work(state);
          if (revision !== state.revision || pending !== state.outbox.length)
            await tx.put("checkpoint", key(id), JSON.stringify(state));
          return { result, state };
        });
      observe(id, state);
      return result;
    },
  };
  return {
    store,
    read: (id: string) => snapshots.get(id) ?? { revision: 0, entries: [] },
    async refresh(tx: StoreTransaction, ids: Set<string>) {
      for (const id of ids) observe(id, await load(sinks.transaction({ tenantId: id }, tx), id));
    },
  };
}
export function hostedDirectory(
  options: HostedScimOptions,
  durable?: ReturnType<typeof catalogScimStore>,
) {
  const read = options.store ? (id: string) => options.store!.read(id) : durable?.read;
  if (!read) throw Error("SCIM store required");
  const snapshot = read;
  const engine = options.store
    ? createScimEngine({ ...options, store: options.store })
    : createAsyncScimEngine({ ...options, store: durable!.store });
  function matches(userId: string, event: { tenantId: string; userId: string }) {
    const principal = options.principalFor(userId);
    return principal?.tenantId === event.tenantId && principal.scimId === event.userId;
  }
  function stamp(userId: string) {
    const principal = options.principalFor(userId);
    if (!principal) return undefined;
    const { tenantId, scimId } = principal;
    const entry = snapshot(tenantId).entries.find(
      (e) => e.resource.id === scimId && e.resource.meta.resourceType === "User",
    );
    if (!entry || entry.deleted || !entry.resource.active) return null;
    return JSON.stringify([tenantId, scimId, entry.generation]);
  }
  function location(resource: ScimResource) {
    resource.meta.location = "/api/hosted" + resource.meta.location;
  }
  return {
    async refresh(tx: StoreTransaction, users: { id: string }[]) {
      if (!options.store && durable)
        await durable.refresh(
          tx,
          new Set(users.flatMap((u) => options.principalFor(u.id)?.tenantId ?? [])),
        );
    },
    role(w: Workspace, userId: string, base: Role): Role {
      const principal = options.principalFor(userId);
      if (!principal || !options.groupBindings || stamp(userId) === null) return base;
      const bindings = options.groupBindings(w, principal.tenantId);
      let role = base;
      for (const e of snapshot(principal.tenantId).entries) {
        if (e.deleted || !e.resource.members?.some((m) => m.value === principal.scimId)) continue;
        const derived = bindings.get(e.resource.id);
        if (derived === undefined) continue;
        if (!(roles.slice(1) as readonly string[]).includes(derived))
          throw Error("Invalid SCIM role binding");
        if (roles.indexOf(derived) < roles.indexOf(role)) role = derived;
      }
      return role;
    },
    capture(userId: string) {
      const generation = stamp(userId);
      if (generation === null) fail(401, "Directory identity inactive");
      return generation;
    },
    active(userId: string) {
      return stamp(userId) !== null;
    },
    eligible(userId: string, generation?: string) {
      return stamp(userId) === generation;
    },
    matches,
    subscribe: engine.onUserRevoked,
    onRevoked(userId: string, close: () => void) {
      return engine.onUserRevoked((event) => {
        if (matches(userId, event)) close();
      });
    },
    async route(req: Request, path: string) {
      const bearer = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(
        req.headers.get("authorization") ?? "",
      )?.[1];
      if (!bearer || !options.authenticate(bearer))
        return problem(401, "Invalid provisioning credential");
      const match = /^\/api\/hosted\/scim\/v2\/(Users|Groups)(?:\/([^/]+))?$/.exec(path);
      if (!match) return problem(404, "Unknown SCIM route");
      const method = req.method;
      if (
        method !== "GET" &&
        method !== "POST" &&
        method !== "PUT" &&
        method !== "PATCH" &&
        method !== "DELETE"
      )
        return problem(405, "Unsupported method");
      const params = new URL(req.url).searchParams;
      const request: ScimRequest = {
        collection: match[1] === "Users" ? "Users" : "Groups",
        method,
        ...(match[2] && { id: match[2] }),
        ...(req.headers.has("if-match") && { ifMatch: req.headers.get("if-match")! }),
        ...(params.has("filter") && { filter: params.get("filter")! }),
        ...(params.has("count") && { count: Number(params.get("count")) }),
        ...(params.has("startIndex") && { startIndex: Number(params.get("startIndex")) }),
      };
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        try {
          request.body = await body(req, 1024 * 1024);
        } catch (error) {
          if (error instanceof HttpError) return problem(error.status, error.message);
          throw error;
        }
      }
      const result: ScimResponse = await engine.handle(bearer, request);
      const data = result.body;
      if (data && "meta" in data) location(data);
      if (data && "Resources" in data) data.Resources.forEach(location);
      return new Response(data && JSON.stringify(data), {
        status: result.status,
        headers: {
          "content-type": "application/scim+json",
          ...(result.etag && { etag: result.etag }),
          ...(result.location && { location: "/api/hosted" + result.location }),
        },
      });
    },
  };
}
export type HostedDirectory = ReturnType<typeof hostedDirectory>;
