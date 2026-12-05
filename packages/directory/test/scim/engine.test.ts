import { validate } from "@agentrail/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createScimEngine,
  memoryScimStore,
  type ScimFact,
  type ScimRequest,
  type ScimResource,
  type ScimResponse,
} from "../../src/scim/index.ts";

const main = "test-token-main",
  other = "test-token-other",
  second = "test-token-second";
const authenticate = (token: string) =>
  token === main
    ? { tenantId: "a", connectionId: "hr" }
    : token === other
      ? { tenantId: "b", connectionId: "hr" }
      : token === second
        ? { tenantId: "a", connectionId: "backup" }
        : undefined;
const operations = (...Operations: unknown[]) => ({
  schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  Operations,
});
function resource(result: ScimResponse, status: number): ScimResource {
  expect(result.status).toBe(status);
  if (!result.body || !("id" in result.body)) throw Error("Expected a resource");
  expect(result.etag).toBe(result.body.meta.version);
  return result.body;
}
function setup() {
  const store = memoryScimStore(),
    batches: ScimFact[][] = [];
  const engine = createScimEngine({
    authenticate,
    store: {
      read: store.read,
      commit(tenant, revision, changes, facts) {
        if (!store.commit(tenant, revision, changes, facts)) return false;
        batches.push(facts);
        return true;
      },
    },
  });
  const request = (r: ScimRequest, token = main) => engine.handle(token, r);
  const users = (method: ScimRequest["method"], extra: Partial<ScimRequest> = {}) =>
    request({ method, collection: "Users", ...extra });
  const groups = (method: ScimRequest["method"], extra: Partial<ScimRequest> = {}) =>
    request({ method, collection: "Groups", ...extra });
  const person = (name = "lee") =>
    resource(users("POST", { body: { externalId: name, userName: name } }), 201);
  return { engine, batches, store, request, users, groups, person };
}
describe("SCIM provisioning", () => {
  it("keeps the internal principal through renames and refuses externalId or userName collisions", () => {
    const { users, person } = setup();
    const a = person(),
      b = person("alex");
    expect(users("POST", { body: { externalId: "lee", userName: "other" } })).toMatchObject({
      status: 409,
      body: { scimType: "uniqueness" },
    });
    const renamed = resource(
      users("PUT", {
        id: a.id,
        ifMatch: a.meta.version,
        body: { ...a, userName: "Lee2", emails: [{ value: "new@example.test" }] },
      }),
      200,
    );
    expect(renamed.id).toBe(a.id);
    expect(
      users("PATCH", {
        id: b.id,
        body: operations({ op: "replace", path: "userName", value: "LEE2" }),
      }).status,
    ).toBe(409);
    expect(users("PUT", { id: b.id, body: { userName: "alice", externalId: "lee" } }).status).toBe(
      400,
    );
    expect(resource(users("GET", { id: b.id }), 200)).toEqual(b);
    expect(users("GET").body).toMatchObject({ totalResults: 2 });
  });
  it("rejects stale conditional PUT, PATCH and DELETE before writing any facts", () => {
    const { users, person, batches } = setup(),
      a = person();
    const updated = resource(
      users("PATCH", {
        id: a.id,
        body: operations({
          op: "add",
          value: { displayName: "Lee", emails: [{ type: "work", value: "a@example.test" }] },
        }),
      }),
      200,
    );
    expect(updated.meta.version).not.toBe(a.meta.version);
    for (const method of ["PUT", "PATCH", "DELETE"] as const)
      expect(users(method, { id: a.id, ifMatch: a.meta.version }).status).toBe(412);
    expect(batches.length).toBe(2);
    expect(resource(users("GET", { id: a.id }), 200)).toEqual(updated);
  });
  it("applies multi-operation and filtered patches to a private draft", () => {
    const { users, person, batches, engine } = setup(),
      a = person();
    const hook = vi.fn();
    engine.onUserRevoked(hook);
    const emails = [{ value: "a@example.test", type: "work" }];
    const update = operations(
      { op: "add", path: "emails", value: emails },
      { op: "Replace", path: 'emails[type eq "work"].value', value: "b@example.test" },
      { op: "add", path: "name.givenName", value: "Lee" },
    );
    const r = resource(users("PATCH", { id: a.id, body: update }), 200);
    expect(r.emails).toEqual([{ type: "work", value: "b@example.test" }]);
    const remove = { op: "remove", path: 'emails[value eq "b@example.test"]' };
    const failed = operations(
      remove,
      { op: "replace", path: "active", value: false },
      { op: "rename", path: "id", value: "bad" },
    );
    expect(users("PATCH", { id: a.id, body: failed }).status).toBe(400);
    expect(resource(users("GET", { id: a.id }), 200)).toEqual(r);
    expect(hook).not.toHaveBeenCalled();
    expect(batches.length).toBe(2);
    expect(resource(users("PATCH", { id: a.id, body: operations(remove) }), 200).emails).toEqual(
      [],
    );
  });
  it("filters then paginates, including count-only and invalid filters on empty collections", () => {
    const { person, users, groups } = setup();
    person();
    person("lex");
    person("other");
    const filter = '(userName sw "LE" and active eq true) or not (id pr)';
    expect(users("GET", { filter, count: 0 }).body).toMatchObject({
      Resources: [],
      totalResults: 2,
      itemsPerPage: 0,
      startIndex: 1,
    });
    expect(users("GET", { filter, startIndex: 2, count: 1 }).body).toMatchObject({
      totalResults: 2,
      itemsPerPage: 1,
      startIndex: 2,
    });
    expect(groups("GET", { filter: 'id is "x"' })).toMatchObject({
      status: 400,
      body: { scimType: "invalidFilter" },
    });
  });
  it("projects membership by immutable group ID and removes roles as soon as membership changes", () => {
    const { engine, groups, person, batches } = setup(),
      a = person();
    const g = resource(groups("POST", { body: { externalId: "g1", displayName: "owner" } }), 201);
    expect(groups("POST", { body: { externalId: "g1", displayName: "duplicate" } }).status).toBe(
      409,
    );
    const roles = new Map([[g.id, ["approver"] as const]]);
    const body = operations({
      op: "add",
      path: "members",
      value: [{ value: a.id }, { value: a.id }],
    });
    const added = resource(groups("PATCH", { id: g.id, body }), 200);
    expect(added.members).toEqual([{ value: a.id }]);
    expect(batches.at(-1)?.[0]?.payload).toMatchObject({
      resource: { kind: "Group", memberIds: [a.id] },
    });
    expect(engine.rolesFor("a", a.id, roles)).toEqual(["approver"]);
    expect(engine.rolesFor("a", a.id, new Map())).toEqual([]);
    const remove = operations({ op: "remove", path: `members[value eq "${a.id}"]` });
    expect(groups("PATCH", { id: g.id, body: remove }).status).toBe(200);
    expect(engine.rolesFor("a", a.id, roles)).toEqual([]);
    expect(
      groups("PUT", { id: g.id, body: { displayName: "renamed", members: [{ value: a.id }] } })
        .status,
    ).toBe(200);
    expect(engine.groupIdsFor("a", a.id)).toEqual([g.id]);
    expect(groups("DELETE", { id: g.id }).status).toBe(204);
    expect(groups("GET", { id: g.id }).status).toBe(404);
    expect(engine.groupIdsFor("a", a.id)).toEqual([]);
  });
  it("derives tenant and connection from the bearer for all CRUD and membership references", () => {
    const { person, request } = setup(),
      a = person();
    for (const token of [other, second]) {
      for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const)
        expect(request({ method, collection: "Users", id: a.id }, token).status).toBe(404);
      expect(request({ method: "GET", collection: "Users" }, token).body).toMatchObject({
        totalResults: 0,
      });
      expect(
        request(
          {
            method: "POST",
            collection: "Groups",
            body: { displayName: "staff", members: [{ value: a.id }] },
          },
          token,
        ).status,
      ).toBe(404);
      const b = resource(
        request(
          { method: "POST", collection: "Users", body: { externalId: "lee", userName: "unique" } },
          token,
        ),
        201,
      );
      expect(b.id).not.toBe(a.id);
    }
    expect(request({ method: "GET", collection: "Users" }, "test-token-invalid").status).toBe(401);
  });
  it("commits denial and generation before notifying observers and fences old credentials across reactivation", () => {
    const { users, engine, person, store, batches } = setup(),
      a = person();
    const reader = createScimEngine({ authenticate, store });
    const issued = reader.revocationGenerationFor("a", a.id);
    const eligible = () =>
      !reader.isUserRevoked("a", a.id) && issued === reader.revocationGenerationFor("a", a.id);
    expect(eligible()).toBe(true);
    const observed: number[] = [];
    const unsubscribe = engine.onUserRevoked((event) => {
      expect(eligible()).toBe(false);
      expect(event.userId).toBe(a.id);
      observed.push(event.revocationGeneration);
    });
    const active = (value: boolean) =>
      users("PATCH", { id: a.id, body: operations({ op: "replace", path: "active", value }) });
    active(false);
    active(false);
    expect(observed).toEqual([1]);
    active(true);
    expect(reader.isUserRevoked("a", a.id)).toBe(false);
    expect(eligible()).toBe(false);
    active(false);
    expect(users("DELETE", { id: a.id }).status).toBe(204);
    expect(observed).toEqual([1, 2, 3]);
    expect(reader.revocationGenerationFor("a", a.id)).toBe(3);
    expect(users("GET", { id: a.id }).status).toBe(404);

    expect(batches.at(-1)?.map((f) => f.type)).toEqual([
      "directory.scim_synced",
      "directory.user_tombstoned",
      "directory.revocation_bumped",
    ]);
    for (const fact of batches.flat())
      expect(
        validate("Event", {
          ...fact,
          id: "scim:1",
          node: "scim",
          seq: 1,
          hlc: "001795424405000:0001:scim",
          stream: "directory",
          actor: { kind: "system", component: "scim" },
          occurredAt: "2026-12-05T12:00:00Z",
        }).ok,
      ).toBe(true);
    unsubscribe();
    expect(
      resource(users("POST", { body: { userName: "another", externalId: "lee" } }), 201).id,
    ).not.toBe(a.id);
  });
  it("deletes a user's group memberships and updates affected ETags in the same commit", () => {
    const { users, groups, person, batches } = setup(),
      a = person();
    const g = resource(
      groups("POST", { body: { displayName: "staff", members: [{ value: a.id }] } }),
      201,
    );
    expect(users("DELETE", { id: a.id }).status).toBe(204);
    const next = resource(groups("GET", { id: g.id }), 200);
    expect(next.members).toEqual([]);
    expect(next.meta.version).not.toBe(g.meta.version);
    expect(batches.at(-1)?.[1]?.payload).toMatchObject({ resource: { id: g.id, memberIds: [] } });
  });
  it("a rejected transaction publishes no revocation", () => {
    const { store, person } = setup(),
      a = person(),
      engine = createScimEngine({ authenticate, store: { read: store.read, commit: () => false } });
    const hook = vi.fn();
    engine.onUserRevoked(hook);
    expect(engine.handle(main, { collection: "Users", method: "DELETE", id: a.id }).status).toBe(
      409,
    );
    expect(engine.isUserRevoked("a", a.id)).toBe(false);
    expect(hook).not.toHaveBeenCalled();
  });
});

it("denies session, push and apply at use before queued cleanup runs", async () => {
  const { engine, store, person, users } = setup(),
    a = person();
  const reader = createScimEngine({ authenticate, store });
  const credentials = ["session", "push", "apply"].map((kind) => ({
    kind,
    tenantId: "a",
    userId: a.id,
    generation: reader.revocationGenerationFor("a", a.id),
  }));
  const effects = vi.fn();
  const use = (c: (typeof credentials)[number]) => {
    if (
      reader.isUserRevoked(c.tenantId, c.userId) ||
      reader.revocationGenerationFor(c.tenantId, c.userId) !== c.generation
    )
      return false;
    effects(c.kind);
    return true;
  };
  expect(credentials.map(use)).toEqual([true, true, true]);
  const cleanup = vi.fn();
  engine.onUserRevoked(() => queueMicrotask(cleanup));
  expect(users("DELETE", { id: a.id }).status).toBe(204);
  expect(cleanup).not.toHaveBeenCalled();
  expect(credentials.map(use)).toEqual([false, false, false]);
  expect(effects).toHaveBeenCalledTimes(3);
  await Promise.resolve();
  expect(cleanup).toHaveBeenCalledTimes(1);
});

it("retries membership edits without changing the ETag or journal", () => {
  const { groups, person, store } = setup(),
    a = person();
  const g = resource(
    groups("POST", { body: { displayName: "Ops", members: [{ value: a.id }] } }),
    201,
  );
  for (const op of [
    { op: "add", path: "members", value: [{ value: a.id }] },
    { op: "remove", path: 'members[value eq "absent"]' },
  ]) {
    expect(resource(groups("PATCH", { id: g.id, body: operations(op) }), 200)).toEqual(g);
  }
  expect(store.factsFor("a")).toHaveLength(2);
});

it("switches the primary email and removes only values matching a compound selector", () => {
  const { users, person } = setup(),
    a = person();
  const patch = (...ops: unknown[]) =>
    resource(users("PATCH", { id: a.id, body: operations(...ops) }), 200);
  patch({
    op: "add",
    path: "emails",
    value: [
      { type: "work", value: "a@example.test", primary: true },
      { type: "home", value: "b@example.test" },
    ],
  });
  expect(
    patch({ op: "replace", path: 'emails[type eq "home"].primary', value: true }).emails?.map(
      (e) => e.primary,
    ),
  ).toEqual([false, true]);
  expect(
    patch({ op: "remove", path: 'emails[type eq "work" and value ew "example.test"]' }).emails?.map(
      (e) => e.type,
    ),
  ).toEqual(["home"]);
});

it("rolls back even when a later PATCH operation would hide an invalid member reference", () => {
  const { groups } = setup();
  const g = resource(groups("POST", { body: { displayName: "Ops" } }), 201);
  const body = operations(
    { op: "add", path: "members", value: [{ value: "foreign.user" }] },
    { op: "remove", path: "members" },
  );
  expect(groups("PATCH", { id: g.id, body }).status).toBe(404);
  expect(resource(groups("GET", { id: g.id }), 200)).toEqual(g);
});

it("accepts enterprise schemas, string active values and named member removals", () => {
  const { users, groups, person } = setup();
  const enterprise = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
  const a = resource(
    users("POST", {
      body: {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User", enterprise],
        userName: "enterprise",
        active: "true",
        [enterprise]: { department: "Engineering" },
      },
    }),
    201,
  );
  const b = person();
  expect(a.active).toBe(true);
  expect(
    resource(
      users("PATCH", {
        id: a.id,
        body: operations({ op: "replace", path: "active", value: "false" }),
      }),
      200,
    ).active,
  ).toBe(false);
  const g = resource(
    groups("POST", { body: { displayName: "Team", members: [{ value: a.id }, { value: b.id }] } }),
    201,
  );
  expect(
    resource(
      groups("PATCH", {
        id: g.id,
        body: operations({ op: "remove", path: "members", value: [{ value: a.id }] }),
      }),
      200,
    ).members,
  ).toEqual([{ value: b.id }]);
});
