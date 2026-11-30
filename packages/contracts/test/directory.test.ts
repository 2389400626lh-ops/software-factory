import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Directory,
  type PublicDirectory,
  type User,
  validate,
  validateRef,
} from "../src/index.ts";
import { examplesDir, isObject, readText } from "./support.ts";

/**
 * The directory (user.schema.json, ADR-0015) is a runtime record kept on the coordinator, never in
 * a repository, so `factory validate` doesn't read it. Its example is JSON, beside the YAML
 * examples, and this file checks it the way examples.test.ts checks theirs.
 */
const DIRECTORY = "user.schema.json#/$defs/Directory";
const example = JSON.parse(readText(join(examplesDir, "directory/directory.json"))) as Directory;

const user = (patch: Record<string, unknown>): Record<string, unknown> => ({
  id: "alice.chen",
  roles: ["viewer"],
  identities: [],
  status: "active",
  ...patch,
});

describe("the directory example", () => {
  it("validates, and so does every user in it", () => {
    const result = validateRef<Directory>(DIRECTORY, example);
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(example.users.length).toBeGreaterThanOrEqual(4);
    for (const u of example.users) {
      const one = validate("User", u);
      expect(one.ok ? [] : one.errors, u.id).toEqual([]);
    }
  });

  it("covers every role, identity kind and id form", () => {
    const roles = new Set(example.users.flatMap((u) => u.roles));
    expect([...roles].sort()).toEqual(["admin", "approver", "maintainer", "requester", "viewer"]);
    const kinds = new Set(example.users.flatMap((u) => u.identities.map((i) => i.kind)));
    expect([...kinds].sort()).toEqual(["github", "linear", "slack", "tailnet"]);
    // Both separators, and a GitHub identity with and without its numeric id.
    expect(example.users.some((u) => u.id.includes("."))).toBe(true);
    expect(example.users.some((u) => u.id.includes("_"))).toBe(true);
    const githubs = example.users.flatMap((u) => u.identities.filter((i) => i.kind === "github"));
    expect(githubs.some((i) => i.id !== undefined)).toBe(true);
    expect(githubs.some((i) => i.id === undefined)).toBe(true);
  });

  it("follows the directory's own rules the schema can't state", () => {
    const ids = new Set(example.users.map((u) => u.id));
    expect(ids.has(example.owner)).toBe(true);
    for (const group of example.groups) {
      for (const member of group.members) expect(ids.has(member), member).toBe(true);
    }
    // No directory id can be a GitHub login: each has a '.' or an '_' (ADR-0015).
    for (const u of example.users) expect(u.id, u.id).toMatch(/[._]/);
    // One identity names at most one user.
    const keys = example.users.flatMap((u) =>
      u.identities.map((i) => JSON.stringify(i).toLowerCase()),
    );
    expect(new Set(keys).size).toBe(keys.length);
    // A privileged user's bindings carry their stable subject: logins can be renamed and reused
    // (ADR-0015, `unstable_identity`). A viewer may keep a login-only binding.
    const privileged = example.users.filter((u) =>
      u.roles.some((r) => r === "admin" || r === "maintainer" || r === "approver"),
    );
    for (const i of privileged.flatMap((u) => u.identities))
      if (i.kind === "github" || i.kind === "tailnet")
        expect(i.id, JSON.stringify(i)).toBeDefined();
  });

  it("rejects an unknown field in every object", () => {
    let probed = 0;
    const probe = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) probe(item);
        return;
      }
      if (!isObject(node)) return;
      const target = node as Record<string, unknown>;
      target.zz_unknown = 1;
      expect(validateRef(DIRECTORY, example).ok).toBe(false);
      delete target.zz_unknown;
      probed += 1;
      for (const child of Object.values(node)) probe(child);
    };
    probe(example);
    expect(validateRef(DIRECTORY, example).ok).toBe(true);
    expect(probed).toBeGreaterThan(15);
  });
});

describe("user records", () => {
  const rejects: [string, Record<string, unknown>][] = [
    ["an id with capitals", user({ id: "Alice.Chen" })],
    ["an id that starts with a hyphen", user({ id: "-alice.chen" })],
    ["an id shaped like a GitHub login", user({ id: "alice" })],
    ["an id shaped like a hyphenated GitHub login", user({ id: "bob-dev" })],
    ["a local id with a doubled separator", user({ id: "priya..nair" })],
    ["a local id longer than 63 characters", user({ id: `p.${"a".repeat(62)}` })],
    ["no roles", user({ roles: [] })],
    ["an unknown role", user({ roles: ["owner"] })],
    ["a repeated role", user({ roles: ["viewer", "viewer"] })],
    ["an unknown identity kind", user({ identities: [{ kind: "email", address: "a@b.c" }] })],
    [
      "a Slack identity with a lowercase id",
      user({ identities: [{ kind: "slack", team: "T0ACME42", user: "u0alice1" }] }),
    ],
    [
      "a Linear identity that isn't a UUID",
      user({ identities: [{ kind: "linear", organization: "acme", user: "alice" }] }),
    ],
    [
      "a GitHub login with an underscore",
      user({ identities: [{ kind: "github", login: "alice_c" }] }),
    ],
    [
      "a GitHub identity with a non-integer id",
      user({ identities: [{ kind: "github", login: "alice", id: "1012345" }] }),
    ],
    [
      "a tailnet identity whose id isn't decimal text",
      user({ identities: [{ kind: "tailnet", login: "alice@example.com", id: 6012345678901 }] }),
    ],
    ["an unknown status", user({ status: "suspended" })],
  ];
  for (const [what, doc] of rejects) {
    it(`rejects ${what}`, () => {
      expect(validate("User", doc).ok).toBe(false);
    });
  }

  it("accepts local ids with a '.' or an '_'", () => {
    for (const id of ["alice.chen", "bob_okafor", "priya.nair", "ops_bot", "j.doe-2", "a-b_c"]) {
      const result = validate("User", user({ id }));
      expect(result.ok ? [] : result.errors, id).toEqual([]);
    }
  });

  it("rejects a group without members, with empty repos, or with an empty budget", () => {
    const group = (patch: Record<string, unknown>) => ({ id: "platform", members: [], ...patch });
    const ref = "user.schema.json#/$defs/Group";
    expect(validateRef(ref, group({})).ok).toBe(true);
    expect(validateRef(ref, { id: "platform" }).ok).toBe(false);
    expect(validateRef(ref, group({ repos: [] })).ok).toBe(false);
    expect(validateRef(ref, group({ repos: ["not-a-repo"] })).ok).toBe(false);
    expect(validateRef(ref, group({ budgets: {} })).ok).toBe(false);
    expect(validateRef(ref, group({ budgets: { daily: { maxCostUsd: 0 } } })).ok).toBe(false);
    expect(validateRef(ref, group({ id: "Platform" })).ok).toBe(false);
  });

  it("rejects a default role beyond viewer", () => {
    const users: User[] = [];
    const base = { owner: "alice.chen", users, groups: [] };
    expect(validateRef(DIRECTORY, base).ok).toBe(true);
    expect(validateRef(DIRECTORY, { ...base, defaultRole: "viewer" }).ok).toBe(true);
    // An unlisted person may never start work or decide: only directory users do (ADR-0015).
    for (const role of ["requester", "approver", "admin"])
      expect(validateRef(DIRECTORY, { ...base, defaultRole: role }).ok, role).toBe(false);
  });
});

describe("the public directory", () => {
  const PUBLIC = "user.schema.json#/$defs/PublicDirectory";

  it("is the directory without identities, and refuses them", () => {
    const { users, ...rest } = example;
    const view: PublicDirectory = {
      ...rest,
      users: users.map(({ identities: _identities, ...u }) => u),
    };
    const result = validateRef<PublicDirectory>(PUBLIC, view);
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(validateRef(PUBLIC, example).ok).toBe(false);
  });
});

it("validates hosted identity bindings including their connection and stable subject", () => {
  const id = (value: unknown) => validateRef("user.schema.json#/$defs/Identity", value).ok;
  const bitbucket = { kind: "bitbucket", accountUuid: "{00000000-0000-4000-8000-000000000001}" };
  expect(id(bitbucket)).toBe(true);
  expect(id({ ...bitbucket, accountUuid: "renamable-handle" })).toBe(false);
  expect(id({ kind: "oidc", issuer: "https://idp.test", sub: "subject" })).toBe(false);
  expect(id({ kind: "gitlab", origin: "https://gitlab.test", userId: "alice" })).toBe(false);
});
