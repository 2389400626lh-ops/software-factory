import { readFileSync } from "node:fs";
import type { AccessAction, Identity, Principal, Role } from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type DirectorySnapshot,
  decideDirectory,
  directoryDomain,
  directoryView,
  foldDirectory,
  permissionTable,
  soloDirectory,
  type TeamCommand,
} from "../src/index.ts";

const principal = (id: string): Principal => ({ kind: "user", id });
const admin = "alice.chen";
const github = { kind: "github", login: "Alice", id: 11 } as const;
function apply(s: DirectorySnapshot | null, c: TeamCommand, at = "2026-11-25T00:00:00Z") {
  const d = decideDirectory(s, c);
  if (!d.ok) throw Error(d.error);
  const fact = d.facts[0];
  if (!fact) throw Error("expected a change");
  return foldDirectory(s, fact, at);
}
function initialized() {
  return apply(null, { kind: "initialize", id: admin, github });
}

describe("directory decisions", () => {
  it("refuses duplicate users or identities, unknown users and members, and loss of the last active admin", () => {
    let s = initialized();
    function refuses(cmd: TeamCommand, error: string) {
      expect(decideDirectory(s, cmd)).toEqual({ ok: false, error });
    }
    refuses({ kind: "add_user", user: { id: admin, roles: ["viewer"] } }, "duplicate");
    refuses(
      {
        kind: "add_user",
        user: {
          id: "other.user",
          roles: ["viewer"],
          identities: [{ ...github, login: "renamed" }],
        },
      },
      "duplicate",
    );
    refuses({ kind: "update_user", id: "unknown.user", displayName: "Unknown" }, "unknown_user");
    refuses(
      { kind: "put_group", group: { id: "engineering", members: ["unknown.user"] } },
      "unknown_member",
    );
    refuses({ kind: "deactivate_user", id: admin, reason: "retired" }, "last_admin");
    refuses({ kind: "set_roles", id: admin, roles: ["maintainer"] }, "last_admin");
    s = apply(s, { kind: "add_user", user: { id: "other.admin", roles: ["admin"] } });
    s = apply(s, { kind: "deactivate_user", id: "other.admin", reason: "left" });
    refuses({ kind: "set_roles", id: admin, roles: ["approver"] }, "last_admin");
    refuses({ kind: "bind_identity", id: "other.admin", identity: github }, "duplicate");
  });

  it("allows only the current admin to mutate the global directory projection", () => {
    const domain = directoryDomain(),
      state = initialized();
    const cmd = {
      key: "role",
      stream: "directory",
      actor: { kind: "user", id: "other.user" } as const,
      body: {
        kind: "set_default_role",
        role: "viewer",
        authenticatedBy: { kind: "owner_socket" },
      } as const,
    };
    expect(() => domain.decide(cmd, { directory: state }, 0)).toThrow("role_required");
    expect(
      domain.decide({ ...cmd, actor: { kind: "user", id: admin } }, { directory: state }, 0),
    ).toHaveLength(1);
    expect(domain.projections.directory.perStream).toBeUndefined();
  });

  it("resolves stable GitHub ids through renames and gives a recycled login no roles", () => {
    const v = directoryView(initialized());
    expect(v.resolve({ ...github, login: "renamed" })).toEqual(principal(admin));
    expect(v.resolve({ kind: "github", login: "aLICE" })).toEqual(principal("aLICE"));
    const other = v.resolve({ ...github, id: 23 });
    expect(other).toEqual(principal("Alice"));
    expect(v.roles(other)).toEqual([]);
    expect(v.can(other, "directory.manage")).toBe(false);
  });

  it("resolves recycled logins by subject and fails closed on ambiguous login-only records", () => {
    const other = { ...github, id: 22 };
    const s = apply(initialized(), {
      kind: "add_user",
      user: { id: "other.dev", roles: ["viewer"], identities: [other] },
    });
    const view = directoryView(s);
    expect(view.resolve(github)).toEqual(principal(admin));
    expect(view.resolve(other)).toEqual(principal("other.dev"));
    const ambiguous = view.resolve({ kind: "github", login: github.login });
    expect(ambiguous).toEqual(principal(github.login));
    expect(view.roles(ambiguous)).toEqual([]);
  });

  it("expands active holders, group members and repository globs", () => {
    let s = apply(initialized(), {
      kind: "add_user",
      user: { id: "bob.dev", roles: ["maintainer"] },
    });
    s = apply(s, {
      kind: "put_group",
      group: { id: "org/dev", members: [admin, "bob.dev"], repos: ["org/app.*"] },
    });
    expect(directoryView(s).expand("role:approver")).toEqual([
      principal(admin),
      principal("bob.dev"),
    ]);
    s = apply(s, { kind: "deactivate_user", id: "bob.dev", reason: "left" });
    s = apply(s, { kind: "set_default_role", role: "viewer" });
    const v = directoryView(s);
    for (const ref of ["role:approver", "team:org/dev", "group:org/dev"])
      expect(v.expand(ref)).toEqual([principal(admin)]);
    expect(v.can(principal("bob.dev"), "read")).toBe(false);
    expect(v.can(principal("outside"), "read")).toBe(true);
    expect(v.can(principal("outside"), "read_restricted")).toBe(false);
    expect(v.owners("org/app.js")).toEqual(s.groups);
    expect(v.owners("org/appXjs")).toEqual([]);
  });

  it("agrees with every action and checkmark in ADR-0015", () => {
    const adr = readFileSync(
      new URL("../../../docs/decisions/0015-users-roles-identity.md", import.meta.url),
      "utf8",
    );
    const table = adr.split("| `AccessAction`")[1]?.split("\n\n")[0];
    if (!table) throw Error("missing permission table");
    const checked: string[] = [];
    const roles: Role[] = ["viewer", "requester", "approver", "maintainer", "admin"];
    for (const row of table.split("\n").slice(2)) {
      const [actions, ...cells] = row.split("|").slice(1, -1);
      for (const match of (actions ?? "").matchAll(/`([\w.]+)`/g)) {
        const action = match[1] as AccessAction;
        checked.push(action);
        for (const [i, role] of roles.entries()) {
          const p = principal("one.user");
          const s = apply(initialized(), { kind: "add_user", user: { id: p.id, roles: [role] } });
          expect(directoryView(s).can(p, action, { requester: p })).toBe(cells[i]?.trim() === "✓");
          if (action === "runs.act_own")
            expect(directoryView(s).can(p, action, { requester: principal(admin) })).toBe(false);
        }
      }
    }
    expect(checked.sort()).toEqual(Object.keys(permissionTable).sort());
  });

  it("keeps solo owner access, account exclusions and unresolved roles", () => {
    const v = soloDirectory(principal("Alice"));
    for (const action of Object.keys(permissionTable) as AccessAction[])
      expect(v.can(principal("ALICE"), action)).toBe(true);
    expect(v.samePerson(principal("alice"), { kind: "bot", id: "ALICE" })).toBe(true);
    expect(v.can(principal("bob"), "approvals.decide")).toBe(true);
    expect(v.expand("role:approver")).toBeUndefined();
  });

  it("preserves exactly the shared-user exclusions across arbitrary bind, unbind and move histories", () => {
    const identities: Identity[] = [
      { kind: "github", login: "legacy", id: 21 },
      { kind: "slack", team: "TACME", user: "USAM" },
      { kind: "github", login: "other-login", id: 32 },
    ];
    const raw = identities.map((i) => soloDirectory(principal(admin)).resolve(i));
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.integer({ min: 0, max: 2 }), fc.constantFrom(admin, "bob.dev", null)),
          { maxLength: 45 },
        ),
        (moves) => {
          let s = apply(initialized(), {
            kind: "add_user",
            user: { id: "bob.dev", roles: ["approver"] },
          });
          const ever = identities.map(() => new Set<string>());
          const current = new Map<number, string>();
          for (const [index, id] of moves) {
            const identity = identities[index] as Identity,
              previous = current.get(index);
            if (previous) s = apply(s, { kind: "unbind_identity", id: previous, identity });
            current.delete(index);
            if (id) {
              s = apply(s, { kind: "bind_identity", id, identity });
              current.set(index, id);
              ever[index]?.add(id);
            }
          }
          const v = directoryView(s);
          for (const [i, a] of raw.entries()) {
            expect(v.roles(a)).toEqual([]);
            for (const id of [admin, "bob.dev"])
              expect(v.samePerson(a, principal(id))).toBe(ever[i]?.has(id));
            for (const [j, b] of raw.entries())
              expect(v.samePerson(a, b)).toBe(
                i === j || [...(ever[i] ?? [])].some((id) => ever[j]?.has(id)),
              );
          }
        },
      ),
    );
  });
});

it("replays the directory across streams, deduplicates retries and serializes conflicting bindings", async () => {
  const store = memoryStore();
  const e = engine(store, "coord", directoryDomain());
  const cmd = (key: string, body: TeamCommand) => ({
    key,
    body: { ...body, authenticatedBy: { kind: "owner_socket" } as const },
    stream: "directory",
    actor: { kind: "user", id: admin } as const,
  });
  const init = cmd("init", { kind: "initialize", id: admin, github });
  await expect(
    e.handle({ ...init, body: { ...init.body, authenticatedBy: { kind: "owner_session" } } }),
  ).rejects.toThrow("role_required");
  const first = await e.handle(init);
  expect(first).toMatchObject({ ok: true, ids: ["coord:1"] });
  expect(await e.handle(init)).toEqual(first);
  const id = "bob.dev";
  await e.handle(cmd("add", { kind: "add_user", user: { id, roles: ["viewer"] } }));
  const identity: Identity = { kind: "slack", team: "TACME", user: "UENG" };
  const results = await Promise.allSettled([
    e.handle(cmd("bind-a", { kind: "bind_identity", id: admin, identity })),
    e.handle(cmd("bind-b", { kind: "bind_identity", id, identity })),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((r) => r.status === "rejected");
  expect(rejected?.reason).toMatchObject({ code: "duplicate" });
  const views = await e.projections("run:unrelated");
  expect(views.directory?.bindings).toHaveLength(2);
  expect(await e.replay()).toEqual({ matches: true, rebuilt: views });
  await store.close();
});

it("requires a stable subject at grant, promotion, binding and authentication time", () => {
  const weak: Identity = { kind: "github", login: "someone" };
  const id = "review.user";
  let s = initialized();
  for (const role of ["admin", "maintainer", "approver"] as const)
    expect(
      decideDirectory(s, { kind: "add_user", user: { id, roles: [role], identities: [weak] } }),
    ).toEqual({ ok: false, error: "unstable_identity" });
  s = apply(s, { kind: "add_user", user: { id, roles: ["viewer"], identities: [weak] } });
  expect(directoryView(s).resolve(weak)).toEqual(principal(id));
  expect(decideDirectory(s, { kind: "set_roles", id, roles: ["approver"] })).toEqual({
    ok: false,
    error: "unstable_identity",
  });
  expect(
    decideDirectory(s, {
      kind: "bind_identity",
      id: admin,
      identity: { kind: "tailnet", login: "old@example.org" },
    }),
  ).toEqual({ ok: false, error: "unstable_identity" });
  // A pre-existing projection can contain a weak binding. Supplying an incoming
  // numeric id can't turn that binding into proof of the privileged account.
  const old = foldDirectory(
    s,
    { type: "user.roles_set", typeVersion: 1, payload: { id, roles: ["admin"] } },
    "2026-11-25T01:00:00Z",
  );
  const v = directoryView(old);
  expect(v.resolve({ ...weak, id: 456 })).toEqual(principal("someone"));
  expect(v.canActAs({ ...weak, id: 456 }, principal(id), "directory.manage")).toBe(false);
});

it("keeps the recorded owner's authority separate from a moved Slack identity", () => {
  const moved: Identity = { kind: "slack", team: "TACME", user: "UPRIYA" };
  const priya = principal("priya.dev"),
    dev = principal("dev.ops");
  const kept: Identity = { kind: "github", login: "priya", id: 454 };
  let s = apply(initialized(), {
    kind: "add_user",
    user: { id: priya.id, roles: ["requester"], identities: [moved, kept] },
  });
  s = apply(s, { kind: "add_user", user: { id: dev.id, roles: ["requester"] } });
  const run = { requester: directoryView(s).resolve(moved) };
  s = apply(s, { kind: "unbind_identity", id: priya.id, identity: moved });
  s = apply(s, { kind: "bind_identity", id: dev.id, identity: moved });
  const current = directoryView(s);
  expect(current.samePerson(dev, priya)).toBe(true);
  expect(current.can(dev, "runs.act_own", run)).toBe(false);
  expect(current.canActAs(moved, dev, "runs.act_own", run)).toBe(false);
  expect(current.canActAs(moved, priya, "runs.act_own", run)).toBe(false);
  expect(current.canActAs(kept, priya, "runs.act_own", run)).toBe(true);
});

it("accepts a tailnet binding for a privileged user only with WhoIs's stable user id", () => {
  const s = initialized();
  expect(
    decideDirectory(s, {
      kind: "bind_identity",
      id: admin,
      identity: { kind: "tailnet", login: "alice@example.org" },
    }),
  ).toEqual({ ok: false, error: "unstable_identity" });
  const bound = apply(s, {
    kind: "bind_identity",
    id: admin,
    identity: { kind: "tailnet", login: "alice@example.org", id: "4242" },
  });
  const view = directoryView(bound);
  // The id decides, so a reassigned login can't take the binding over.
  expect(view.resolve({ kind: "tailnet", login: "alice@example.org", id: "4242" })).toEqual(
    principal(admin),
  );
  expect(view.resolve({ kind: "tailnet", login: "renamed@example.org", id: "4242" })).toEqual(
    principal(admin),
  );
  expect(view.resolve({ kind: "tailnet", login: "alice@example.org", id: "9999" })).not.toEqual(
    principal(admin),
  );
});

it("audits directory profile changes and restores a deactivated user's grants", () => {
  let snapshot = initialized();
  const id = "other.user";
  const identity = { kind: "github", login: "other", id: 22 } as const;
  snapshot = apply(snapshot, {
    kind: "add_user",
    user: { id, roles: ["approver"], identities: [identity] },
  });
  const bindings = snapshot.bindings;
  snapshot = apply(snapshot, { kind: "update_user", id, displayName: "Other User" });
  expect(decideDirectory(snapshot, { kind: "reactivate_user", id })).toEqual({
    ok: false,
    error: "duplicate",
  });
  snapshot = apply(snapshot, { kind: "deactivate_user", id, reason: "on leave" });
  snapshot = apply(snapshot, { kind: "reactivate_user", id });
  expect(snapshot.users[1]).toEqual({
    id,
    displayName: "Other User",
    status: "active",
    roles: ["approver"],
    identities: [identity],
  });
  expect(snapshot.bindings).toEqual(bindings);
});

it("only permits viewer as the default role, even for untyped commands", () => {
  const snapshot = initialized();
  for (const role of ["requester", "approver", "maintainer", "admin"]) {
    expect(decideDirectory(snapshot, { kind: "set_default_role", role } as TeamCommand).ok).toBe(
      false,
    );
  }
  const open = apply(snapshot, { kind: "set_default_role", role: "viewer" });
  expect(apply(open, { kind: "set_default_role", role: null }).defaultRole).toBeUndefined();
});
