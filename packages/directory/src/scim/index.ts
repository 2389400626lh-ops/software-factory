import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Role } from "@agentrail/contracts";
import { attributes, patch } from "./attributes.ts";
import { filterResources } from "./filter.ts";
import {
  type Attributes,
  type Collection,
  core,
  invalid,
  message,
  type Revocation,
  type ScimEntry,
  ScimError,
  type ScimFact,
  type ScimResource,
  type ScimScope,
  type ScimStore,
} from "./model.ts";

export {
  memoryScimStore,
  type Revocation,
  type ScimEntry,
  type ScimFact,
  type ScimResource,
  type ScimScope,
  type ScimSnapshot,
  type ScimStore,
} from "./model.ts";
export type ScimRequest = {
  collection: Collection;
  method: "POST" | "GET" | "PUT" | "PATCH" | "DELETE";
  id?: string;
  body?: unknown;
  ifMatch?: string;
  filter?: string;
  startIndex?: number;
  count?: number;
};
export type ScimResponse = {
  status: number;
  etag?: string;
  location?: string;
  body?:
    | ScimResource
    | {
        schemas: string[];
        totalResults: number;
        startIndex: number;
        itemsPerPage: number;
        Resources: ScimResource[];
      }
    | { schemas: string[]; status: string; detail: string; scimType?: string };
};
function notFound(): never {
  throw new ScimError(404, "Resource not found");
}
function conflict(): never {
  throw new ScimError(409, "Conflicting resource identifier", "uniqueness");
}
function versionConflict(): never {
  throw new ScimError(412, "Resource version changed");
}
function response(resource: ScimResource, status = 200): ScimResponse {
  return {
    status,
    etag: resource.meta.version,
    location: resource.meta.location,
    body: structuredClone(resource),
  };
}
function list(req: ScimRequest, entries: ScimEntry[]): ScimResponse {
  const matches = filterResources(req.filter, req.collection);
  const start = req.startIndex ?? 1,
    count = req.count ?? 100;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count)) invalid("Invalid pagination");
  const startIndex = Math.max(1, start);
  const rows = entries
    .map((e) => e.resource)
    .filter(matches)
    .sort((a, b) => a.id.localeCompare(b.id));
  const page = rows.slice(startIndex - 1, startIndex - 1 + Math.max(0, count));
  return {
    status: 200,
    body: {
      schemas: [message + "ListResponse"],
      Resources: structuredClone(page),
      startIndex,
      totalResults: rows.length,
      itemsPerPage: page.length,
    },
  };
}
function synced(scope: ScimScope, r: ScimResource): ScimFact {
  return {
    type: "directory.scim_synced",
    typeVersion: 1,
    payload: {
      ...scope,
      externalId: r.externalId ?? r.id,
      resourceVersion: r.meta.version,
      resource:
        r.meta.resourceType === "User"
          ? { kind: "User", id: r.id, active: r.active === true }
          : { kind: "Group", id: r.id, memberIds: (r.members ?? []).map((m) => m.value) },
    },
  };
}
export function createScimEngine(options: {
  authenticate: (bearer: string) => ScimScope | undefined;
  store: ScimStore;
}) {
  const { store } = options;
  const subscribers = new Set<(event: Revocation) => void>();
  const pending = new Map<
    string,
    { event: Revocation; listeners: Set<(event: Revocation) => void> }
  >();
  function notify(tenantId: string) {
    const notification = pending.get(tenantId);
    if (!notification) return;
    const failures: unknown[] = [];
    for (const listener of notification.listeners) {
      try {
        if (subscribers.has(listener)) listener({ ...notification.event });
        notification.listeners.delete(listener);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "SCIM revocation committed, notification failed");
    pending.delete(tenantId);
  }
  function execute(scope: ScimScope, req: ScimRequest): ScimResponse {
    const { tenantId, connectionId } = scope;
    const snapshot = store.read(tenantId);
    const kind =
      req.collection === "Users" ? "User" : req.collection === "Groups" ? "Group" : notFound();
    const visible = snapshot.entries.filter(
      (e) => e.connectionId === connectionId && e.resource.meta.resourceType === kind && !e.deleted,
    );
    const prior = visible.find((e) => e.resource.id === req.id);
    if (req.id !== undefined && !prior) notFound();
    if (req.method === "GET") return prior ? response(prior.resource) : list(req, visible);
    if (
      (req.method === "POST") !== (req.id === undefined) ||
      !["POST", "PUT", "PATCH", "DELETE"].includes(req.method)
    )
      throw new ScimError(405, "Unsupported method for endpoint");
    if (
      req.ifMatch !== undefined &&
      (!prior ||
        (req.ifMatch !== "*" &&
          !req.ifMatch.split(",").some((v) => v.trim() === prior.resource.meta.version)))
    )
      versionConflict();
    const deleted = req.method === "DELETE";
    const old = prior?.resource;
    const knownMembers = new Set(
      snapshot.entries
        .filter(
          (e) =>
            !e.deleted &&
            e.connectionId === connectionId &&
            e.resource.meta.resourceType === "User",
        )
        .map((e) => e.resource.id),
    );
    function validateReferences(data: Attributes) {
      if (data.members?.some((m) => !knownMembers.has(m.value))) notFound();
      if (
        data.userName !== undefined &&
        snapshot.entries.some(
          (e) =>
            !e.deleted &&
            e !== prior &&
            e.resource.userName?.toLowerCase() === data.userName?.toLowerCase(),
        )
      )
        conflict();
    }
    const data =
      deleted && old
        ? attributes(old, req.collection)
        : req.method === "PATCH" && old
          ? patch(old, req.body, req.collection, validateReferences)
          : attributes(req.body, req.collection);
    if (old?.externalId !== undefined) {
      if (data.externalId !== undefined && data.externalId !== old.externalId)
        invalid("externalId is immutable", "mutability");
      data.externalId = old.externalId;
    }
    if (
      snapshot.entries.some(
        (e) =>
          !e.deleted &&
          e !== prior &&
          e.connectionId === connectionId &&
          e.resource.meta.resourceType === kind &&
          data.externalId !== undefined &&
          (e.resource.externalId ?? e.resource.id) === data.externalId,
      )
    )
      conflict();
    if (kind === "User") {
      data.active = deleted ? false : (data.active ?? old?.active ?? true);
    } else if (deleted) data.members = [];
    validateReferences(data);
    if (old && !deleted && isDeepStrictEqual(data, attributes(old, req.collection)))
      return response(old);
    const now = new Date().toISOString(),
      version = '"' + (snapshot.revision + 1) + '"';
    const id = old?.id ?? "scim." + randomUUID();
    const r: ScimResource = {
      ...data,
      id,
      schemas: [core + kind],
      meta: {
        resourceType: kind,
        location: "/scim/v2/" + req.collection + "/" + id,
        version,
        created: old?.meta.created ?? now,
        lastModified: now,
      },
    };
    const revoke = kind === "User" && !data.active && (old?.active !== false || deleted);
    const generation = (prior?.generation ?? 0) + Number(revoke);
    const changes: ScimEntry[] = [{ connectionId, resource: r, deleted, generation }];
    const facts: ScimFact[] = [synced(scope, r)];
    // Deleted principals must disappear from returned group membership and the journal together.
    if (deleted && kind === "User") {
      for (const e of snapshot.entries) {
        if (!e.resource.members?.some((m) => m.value === id) || e.deleted) continue;
        const group = {
          ...e.resource,
          members: e.resource.members.filter((m) => m.value !== id),
          meta: { ...e.resource.meta, version, lastModified: now },
        };
        changes.push({ ...e, resource: group });
        facts.push(synced({ tenantId, connectionId: e.connectionId }, group));
      }
    }
    const event: Revocation = {
      ...scope,
      externalId: r.externalId ?? id,
      userId: id,
      resourceVersion: version,
      revocationGeneration: generation,
    };
    if (revoke)
      facts.push(
        { type: "directory.user_tombstoned", typeVersion: 1, payload: event },
        { type: "directory.revocation_bumped", typeVersion: 1, payload: event },
      );
    if (!store.commit(tenantId, snapshot.revision, changes, facts)) {
      if (req.ifMatch !== undefined) versionConflict();
      throw new ScimError(409, "Concurrent tenant update. Retry the request.");
    }
    if (revoke) {
      pending.set(tenantId, { event, listeners: new Set(subscribers) });
      notify(tenantId);
    }
    return deleted ? { status: 204 } : response(r, old ? 200 : 201);
  }
  function user(tenantId: string, userId: string) {
    return store
      .read(tenantId)
      .entries.find((e) => e.resource.id === userId && e.resource.meta.resourceType === "User");
  }
  function groupIdsFor(tenantId: string, userId: string): string[] {
    const { entries } = store.read(tenantId);
    if (!entries.some((e) => e.resource.id === userId && !e.deleted && e.resource.active))
      return [];
    return entries
      .filter((e) => !e.deleted && e.resource.members?.some((m) => m.value === userId))
      .map((e) => e.resource.id);
  }
  return {
    handle(bearer: string, request: ScimRequest): ScimResponse {
      try {
        const scope = bearer && options.authenticate(bearer);
        if (!scope || !scope.tenantId || !scope.connectionId)
          throw new ScimError(401, "Invalid provisioning credential");
        notify(scope.tenantId);
        return execute({ tenantId: scope.tenantId, connectionId: scope.connectionId }, request);
      } catch (e) {
        if (!(e instanceof ScimError)) throw e;
        return {
          status: e.status,
          body: {
            schemas: [message + "Error"],
            status: String(e.status),
            detail: e.message,
            ...(e.scimType && { scimType: e.scimType }),
          },
        };
      }
    },
    isUserRevoked(tenantId: string, userId: string): boolean {
      return user(tenantId, userId)?.resource.active === false;
    },
    revocationGenerationFor(tenantId: string, userId: string): number {
      return user(tenantId, userId)?.generation ?? 0;
    },
    onUserRevoked(listener: (event: Revocation) => void): () => void {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    groupIdsFor,
    rolesFor(
      tenantId: string,
      userId: string,
      bindings: ReadonlyMap<string, readonly Role[]>,
    ): Role[] {
      return [...new Set(groupIdsFor(tenantId, userId).flatMap((id) => bindings.get(id) ?? []))];
    },
  };
}
