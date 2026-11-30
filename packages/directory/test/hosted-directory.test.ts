import { generateKeyPairSync } from "node:crypto";
import { engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import {
  anchorOrgJournal,
  appendOrgChange,
  type DirectoryFact,
  type DirectorySnapshot,
  decideDirectory,
  directoryView,
  foldDirectory,
  groupGrants,
  hostedDirectoryDomain,
  identityPrincipal,
  type LoginResult,
  type LoginSession,
  linkSsoIdentity,
  mergeSsoUsers,
  type OrgHierarchy,
  type OrgJournal,
  type OrgStore,
  orgControlPlane,
  orgJournalStore,
  provisionSso,
  SSO_MAX_STALENESS_MS,
  scopedRoles,
  type TeamCommand,
  verifyOrgJournal,
} from "../src/index.ts";

const now = 1000000,
  person = (id: string) => ({ kind: "user" as const, id });
const gitlab = {
  kind: "gitlab",
  origin: "https://gitlab.test",
  userId: "41",
  login: "alice",
} as const;
function fold(s: DirectorySnapshot | null, facts: DirectoryFact[]) {
  for (const fact of facts) s = foldDirectory(s, fact, new Date(now).toISOString());
  if (!s) throw Error("Missing directory");
  return s;
}
function apply(s: DirectorySnapshot | null, c: TeamCommand) {
  const d = decideDirectory(s, c);
  if (!d.ok) throw Error(d.error);
  return fold(s, d.facts);
}
const base = () => apply(null, { kind: "initialize", id: "team.owner", identity: gitlab });
const session: LoginSession = {
  tenantId: "t",
  teamId: "a",
  userId: "team.owner",
  sessionId: "test-session",
  epoch: 0,
};
const login: LoginResult = {
  context: { tenantId: "t", teamId: "a", connectionId: "oidc", browserId: "browser" },
  proof: {
    identity: { kind: "oidc", issuer: "https://idp.test", sub: "subject" },
    groups: ["reviewers"],
    expiresAt: now + 3600000,
    checkedAt: now,
  },
};
const linking = { ...login, context: { ...login.context, link: session } };
it("initializes provider-only teams and resolves same-named owners only on the configured origin", () => {
  const s = apply(base(), {
    kind: "add_user",
    user: {
      id: "gh.user",
      roles: ["viewer"],
      identities: [{ kind: "github", id: 17, login: "alice" }],
    },
  });
  const v = directoryView(s);
  expect(v.expandForForge("@alice", gitlab)).toEqual([person("team.owner")]);
  expect(v.expandForForge("user:alice", { kind: "github" })).toEqual([person("gh.user")]);
  expect(v.expandForForge("@alice", { ...gitlab, origin: "https://other.test" })).toBeUndefined();
  expect(v.resolve({ ...gitlab, login: "renamed" })).toEqual(person("team.owner"));
  const bb = {
    kind: "bitbucket",
    accountUuid: "{00000000-0000-4000-8000-000000000001}",
    login: "alice",
  } as const;
  expect(
    directoryView(apply(null, { kind: "initialize", id: "bb.owner", identity: bb })).resolve(bb),
  ).toEqual(person("bb.owner"));
  expect(identityPrincipal(bb).id).toContain("bitbucket/");
});
it("requires both proofs for linking, admin authority for merging and preserves historical exclusions", () => {
  const s = base(),
    jit = provisionSso(s, login, now, () => true),
    separate = fold(s, jit.facts);
  expect(separate.users.at(-1)?.roles).toEqual(["viewer"]);
  expect(() => linkSsoIdentity(s, linking, { ...session, sessionId: "other" }, now)).toThrow();
  expect(() => linkSsoIdentity(separate, linking, session, now)).toThrow();
  const before = fold(s, [linkSsoIdentity(s, linking, session, now)]);
  expect(
    directoryView(before).samePerson(
      identityPrincipal({ ...login.proof.identity, connectionId: "oidc" }),
      identityPrincipal(gitlab),
    ),
  ).toBe(true);
  expect(() => mergeSsoUsers(separate, linking, session, now, jit.id)).toThrow();
  const merged = fold(separate, [mergeSsoUsers(separate, linking, session, now, "team.owner")]);
  expect(merged.sessionEpochs?.[session.userId]).toBe(1);
  expect(directoryView(merged).samePerson(person(jit.id), identityPrincipal(gitlab))).toBe(true);
  expect(directoryView(merged).roles(person(jit.id))).toEqual([]);
  expect(() => linkSsoIdentity(merged, linking, session, now)).toThrow();
  const disabled = apply(separate, { kind: "deactivate_user", id: jit.id, reason: "offboarded" });
  expect(() => provisionSso(disabled, login, now, () => true)).toThrow();
});
it("rechecks scoped SSO grants and historical authors on every action", () => {
  const s = base(),
    jit = provisionSso(s, login, now, () => true);
  let state = fold(s, jit.facts);
  const grants = groupGrants(jit.id, "oidc", login.proof, [
    { group: "reviewers", scope: { kind: "project", id: "p1" }, role: "approver" },
  ]);
  const org: OrgHierarchy = {
    tenantId: "t",
    orgId: "org",
    teams: [{ id: "a", projects: ["p1", "p2"] }],
    grants,
  };
  const first = appendOrgChange(
    { entries: [], pending: [] },
    { expectedRevision: 0, actor: "bootstrap", action: "initialize", reason: "test", next: org },
    now,
  );
  state = fold(state, first.pending);
  let clock = now;
  const scope = {
    tenantId: "t",
    teamId: "a",
    revision: 1,
    projectId: "p1",
    forge: gitlab,
    now: () => clock,
  };
  const author = identityPrincipal(gitlab),
    voter = person(jit.id);
  const mayVote = (v: ReturnType<typeof directoryView>) => v.canVoteOnChange(voter, [author]);
  expect(directoryView(state, scope).can(voter, "read")).toBe(true);
  expect(mayVote(directoryView(state, scope))).toBe(false);
  state = apply(state, { kind: "unbind_hosted_identity", id: "team.owner", identity: gitlab });
  state = apply(state, { kind: "bind_hosted_identity", id: jit.id, identity: gitlab });
  const view = directoryView(state, scope);
  expect(view.can(voter, "approvals.decide")).toBe(true);
  const sso = { ...login.proof.identity, connectionId: "oidc" };
  expect(view.canActAs(sso, voter, "approvals.decide")).toBe(true);
  expect(view.canVoteOnChange(voter, [person("other.user")])).toBe(true);
  expect(view.canVoteOnChange(voter, [null])).toBe(false);
  expect(mayVote(view)).toBe(false);
  expect(directoryView(state, { ...scope, revision: 2 }).can(voter, "approvals.decide")).toBe(
    false,
  );
  expect(directoryView(state, { ...scope, projectId: "p2" }).can(voter, "read")).toBe(false);
  expect(
    directoryView(state, { ...scope, forge: { kind: "github" } }).can(voter, "approvals.decide"),
  ).toBe(false);
  clock += SSO_MAX_STALENESS_MS;
  expect(view.can(voter, "approvals.decide")).toBe(false);
  expect(view.canActAs(gitlab, voter, "approvals.decide")).toBe(false);
  expect(view.canActAs(sso, voter, "approvals.decide")).toBe(false);
  expect(view.canVoteOnChange(voter, [person("other.user")])).toBe(false);
  clock = now;
  const materialized = first.pending[0];
  if (!materialized) throw Error("Expected team grant");
  const revoked = fold(state, [
    { ...materialized, payload: { ...materialized.payload, revision: 2, grants: [] } },
  ]);
  expect(directoryView(revoked, { ...scope, revision: 2 }).can(voter, "approvals.decide")).toBe(
    false,
  );
});
it("replays durable fanout after interruption and verifies the org checkpoint", async () => {
  let data: OrgJournal = { entries: [], pending: [] };
  const store: OrgStore = {
    transaction: async (_tenant, fn) =>
      fn(structuredClone(data), async (next) => {
        data = structuredClone(next);
      }),
  };
  const org: OrgHierarchy = {
    tenantId: "t",
    orgId: "org",
    teams: [
      { id: "a", projects: ["p"] },
      { id: "b", projects: [] },
    ],
    grants: [
      {
        scope: { kind: "org", id: "org" },
        role: "org_admin",
        source: "admin",
        userId: "team.owner",
      },
    ],
  };
  const plane = orgControlPlane(store),
    change = {
      expectedRevision: 0,
      actor: "team.owner",
      reason: "test",
      action: "configure",
      next: org,
    };
  await plane.change("t", change, now);
  const histories = new Map<string, DirectoryFact[]>();
  async function deliver(_key: string, fact: (typeof data.pending)[number]) {
    const history = histories.get(fact.payload.teamId) ?? [];
    histories.set(fact.payload.teamId, [...history, fact]);
  }
  await expect(
    plane.drain("t", async (k, f) => {
      await deliver(k, f);
      throw Error("interrupted");
    }),
  ).rejects.toThrow();
  await orgControlPlane(store).drain("t", deliver);
  for (const team of org.teams)
    expect(fold(base(), histories.get(team.id) ?? []).org?.revision).toBe(1);
  await expect(plane.change("t", { ...change, actor: "other.user" }, now)).rejects.toThrow();
  await plane.change("t", { ...change, expectedRevision: 1, next: { ...org, grants: [] } }, now);
  const keys = generateKeyPairSync("ed25519"),
    checkpoint = anchorOrgJournal(data.entries, keys.privateKey);
  expect(verifyOrgJournal(data.entries, checkpoint, keys.publicKey)).toBe(true);
  expect(verifyOrgJournal(data.entries.slice(1), checkpoint, keys.publicKey)).toBe(false);
  expect(
    verifyOrgJournal(
      data.entries.map((e) => ({ ...e, actor: "other.user" })),
      checkpoint,
      keys.publicKey,
    ),
  ).toBe(false);
  const domain = hostedDirectoryDomain({ tenantId: "other", teamId: "a", admit: () => true });
  expect(() =>
    domain.decide(
      {
        actor: { kind: "system", component: "org-fanout" },
        stream: "directory",
        key: "k",
        body: { kind: "org_materialize", fact: data.pending[0]! },
      },
      { directory: base() },
      now,
    ),
  ).toThrow();
});

it("scopes forge group handles and immutable repository ownership to their provider", () => {
  const grouped = apply(base(), {
    kind: "put_group",
    group: { id: "ops", members: ["team.owner"], repos: ["repo/*"] },
  });
  const s = apply(grouped, {
    kind: "set_forge_group",
    mapping: {
      forge: { kind: "gitlab", origin: gitlab.origin },
      handle: "acme/ops",
      groupId: "ops",
      repositoryIds: ["72"],
    },
  });
  const scope = { tenantId: "t", teamId: "a", revision: 0, forge: gitlab };
  const view = directoryView(s, scope);
  expect(view.expandForForge("@acme/ops", gitlab)).toEqual([person("team.owner")]);
  expect(view.expandForForge(`user:${identityPrincipal(gitlab).id}`, gitlab)).toEqual([
    person("team.owner"),
  ]);
  expect(view.owners("72").map((g) => g.id)).toEqual(["ops"]);
  expect(
    directoryView(s, { ...scope, forge: { kind: "gitlab", origin: "https://other.test" } }).owners(
      "72",
    ),
  ).toEqual([]);
});

it("commits and replays hosted facts through the directory engine", async () => {
  const store = memoryStore(),
    domain = hostedDirectoryDomain({ tenantId: "t", teamId: "a", admit: () => true });
  try {
    const e = engine(store, "coord", domain, () => now);
    await e.handle({
      key: "init",
      stream: "directory",
      actor: { kind: "user", id: "team.owner" },
      body: {
        kind: "initialize",
        id: "team.owner",
        identity: gitlab,
        authenticatedBy: { kind: "owner_socket" },
      },
    });
    const command = {
      key: "login",
      stream: "directory",
      actor: { kind: "system", component: "sso" },
      body: { kind: "sso_login", result: login },
    } as const;
    const receipt = await e.handle(command);
    expect(receipt.ok).toBe(true);
    expect(await e.handle(command)).toEqual(receipt);
    const { directory } = await e.projections("directory");
    expect(directory?.users).toHaveLength(2);
    expect(directory?.bindings).toHaveLength(2);
    expect((await e.replay()).matches).toBe(true);
  } finally {
    await store.close();
  }
});

it("lets a team admin manage descendants while protecting org grants and sibling teams", () => {
  const org: OrgHierarchy = {
    tenantId: "t",
    orgId: "o",
    teams: [
      { id: "a", projects: [] },
      { id: "b", projects: [] },
    ],
    grants: [
      {
        source: "admin",
        role: "team_admin",
        scope: { kind: "team", id: "a" },
        userId: "team.owner",
      },
    ],
  };
  const change = {
    expectedRevision: 0,
    actor: "team.owner",
    reason: "test",
    action: "configure",
    next: org,
  };
  const journal = appendOrgChange({ entries: [], pending: [] }, change, now);
  const edit = (id: string) => ({
    ...change,
    expectedRevision: 1,
    next: { ...org, teams: org.teams.map((t) => (t.id === id ? { ...t, projects: ["p"] } : t)) },
  });
  expect(appendOrgChange(journal, edit("a"), now).pending.at(-1)?.payload.projects).toEqual(["p"]);
  expect(() => appendOrgChange(journal, edit("b"), now)).toThrow();
  expect(() =>
    appendOrgChange(
      journal,
      {
        ...edit("a"),
        next: {
          ...org,
          grants: [
            ...org.grants,
            {
              scope: { kind: "org", id: "o" },
              source: "admin",
              role: "org_admin",
              userId: "team.owner",
            },
          ],
        },
      },
      now,
    ),
  ).toThrow();
});

it("persists group revocation, including an equal-time removal, across org service restarts", async () => {
  const db = memoryStore(),
    store = orgJournalStore(() => db);
  try {
    const plane = orgControlPlane(store);
    await plane.change(
      "t",
      {
        expectedRevision: 0,
        actor: "team.owner",
        action: "bootstrap",
        reason: "test",
        next: { tenantId: "t", orgId: "o", teams: [{ id: "a", projects: ["p"] }], grants: [] },
      },
      now,
    );
    const rules = [
      { group: "reviewers", scope: { kind: "project", id: "p" }, role: "approver" },
    ] as const;
    await plane.sync("t", "team.owner", "oidc", login.proof, rules, now);
    await plane.sync("t", "team.owner", "oidc", { ...login.proof, groups: [] }, rules, now);
    await expect(plane.sync("t", "team.owner", "oidc", login.proof, rules, now)).rejects.toThrow();
    const facts: DirectoryFact[] = [];
    await orgControlPlane(orgJournalStore(() => db)).drain("t", async (_key, f) => {
      facts.push(f);
    });
    expect(facts).toHaveLength(3);
    expect(fold(base(), facts).org?.grants).toEqual([]);
  } finally {
    await db.close();
  }
});

it("expires JIT reads, renews them at login, and respects an explicit local viewer grant", () => {
  const initial = base(),
    jit = provisionSso(initial, login, now, () => true);
  const state = fold(initial, jit.facts);
  const at = now + SSO_MAX_STALENESS_MS;
  const canRead = (snapshot: DirectorySnapshot, time: number) =>
    directoryView(snapshot, undefined, () => time).can(person(jit.id), "read");
  const { jitGrants: _windows, ...legacy } = state;
  expect(canRead(legacy, now)).toBe(false);
  expect(canRead(fold(legacy, provisionSso(legacy, login, now, () => true).facts), now)).toBe(true);
  expect(canRead(state, now)).toBe(true);
  expect(canRead(state, at)).toBe(false);
  const fresh = { ...login, proof: { ...login.proof, checkedAt: at, expiresAt: at + 1000 } };
  const refreshed = fold(state, provisionSso(state, fresh, at, () => true).facts);
  expect(canRead(refreshed, at)).toBe(true);
  expect(canRead(refreshed, at + 1000)).toBe(false);
  const local = apply(refreshed, { kind: "set_roles", id: jit.id, roles: ["viewer"] });
  expect(canRead(local, at + 1000)).toBe(true);
});
it("refreshes team proofs without advancing the org revision or invalidating a sibling projection", async () => {
  const db = memoryStore(),
    store = orgJournalStore(() => db),
    plane = orgControlPlane(store);
  try {
    const org: OrgHierarchy = {
      tenantId: "t",
      orgId: "o",
      teams: [
        { id: "a", projects: [] },
        { id: "b", projects: [] },
      ],
      grants: [],
    };
    await plane.change(
      "t",
      { expectedRevision: 0, actor: "team.owner", action: "bootstrap", reason: "test", next: org },
      now,
    );
    const rules = [
      { group: "reviewers", scope: { kind: "org", id: "o" }, role: "requester" },
    ] as const;
    const state = fold(base(), [linkSsoIdentity(base(), linking, session, now)]);
    await plane.sync("t", "team.owner", "oidc", login.proof, rules, now);
    const teams = new Map<string, DirectorySnapshot>();
    const drain = () =>
      plane.drain("t", async (_, f) => {
        teams.set(f.payload.teamId, fold(teams.get(f.payload.teamId) ?? state, [f]));
      });
    await drain();
    const sibling = teams.get("b")!;
    const refreshed = now + 600_000;
    await plane.sync(
      "t",
      "team.owner",
      "oidc",
      { ...login.proof, checkedAt: refreshed },
      rules,
      refreshed,
    );
    await store.transaction("t", async (s) => {
      expect(s.entries).toHaveLength(2);
      expect(s.entries[1]?.org.grants[0]).not.toHaveProperty("checkedAt");
    });
    const roles = (s: DirectorySnapshot, time: number) =>
      scopedRoles(s, "team.owner", { tenantId: "t", teamId: "b", revision: 2, now: () => time });
    expect(roles(sibling, refreshed)).toContain("requester");
    await drain();
    expect(roles(teams.get("b")!, now + SSO_MAX_STALENESS_MS)).toContain("requester");
  } finally {
    await db.close();
  }
});

it("migrates snapshot history to immutable revision rows and preserves its signed checkpoint", async () => {
  const db = memoryStore(),
    store = orgJournalStore(() => db),
    keys = generateKeyPairSync("ed25519");
  const org: OrgHierarchy = {
    tenantId: "t",
    orgId: "o",
    teams: [
      { id: "a", projects: ["untouched"] },
      { id: "b", projects: [] },
    ],
    grants: [
      { source: "admin", scope: { kind: "org", id: "o" }, role: "org_admin", userId: "team.owner" },
    ],
  };
  const change = {
    next: org,
    expectedRevision: 0,
    actor: "team.owner",
    reason: "seed",
    action: "bootstrap",
  };
  const seed = appendOrgChange({ entries: [], pending: [] }, change, now);
  const checkpoint = anchorOrgJournal(seed.entries, keys.privateKey);
  const key = JSON.stringify(["org-journal-v1", "t"]);
  try {
    await db.transaction((tx) =>
      tx.put("checkpoint", key, JSON.stringify({ entries: seed.entries, pending: seed.pending })),
    );
    await orgControlPlane(store).change(
      "t",
      {
        ...change,
        expectedRevision: 1,
        next: { ...org, teams: [org.teams[0]!, { id: "b", projects: ["new"] }] },
      },
      now + 1,
    );
    await db.transaction(async (tx) => {
      const head = JSON.parse((await tx.get("checkpoint", key))!);
      expect(head.entries).toBeUndefined();
      expect(head.count).toBe(2);
      const row = JSON.parse((await tx.get("checkpoint", JSON.stringify([key, 2])))!);
      expect(row.teams.add).toEqual([{ id: "b", projects: ["new"] }]);
      expect(row.grants.add).toEqual([]);
    });
    await store.transaction("t", async (state) => {
      expect(verifyOrgJournal(state.entries.slice(0, 1), checkpoint, keys.publicKey)).toBe(true);
      expect(
        verifyOrgJournal(
          state.entries,
          anchorOrgJournal(state.entries, keys.privateKey),
          keys.publicKey,
        ),
      ).toBe(true);
    });
  } finally {
    await db.close();
  }
});
