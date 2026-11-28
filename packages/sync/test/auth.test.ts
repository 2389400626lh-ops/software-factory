// Identity comes from the transport, never from a header (ADR-0013, "Transport and identity").
// The tailnet authenticator runs on factory-net's WhoIs golden files (the wire contract the Go
// tests write); there is no tailnet here.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Principal } from "@agentrail/contracts";
import { isWhoIs, type NetClient, type WhoIs } from "@agentrail/net";
import type { DirectoryView } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FACTORY_CAPABILITY,
  fileNodeKeys,
  memoryNodeKeys,
  type NodeKeys,
  nodeGrants,
  tailnetAuthenticator,
  tailnetNames,
  unixAuthenticator,
} from "../src/index.ts";

const testdata = fileURLToPath(
  new URL("../../../go/factory-net/internal/api/testdata/", import.meta.url),
);
function golden(name: "whois-user.json" | "whois-tagged.json"): WhoIs {
  const value: unknown = JSON.parse(readFileSync(join(testdata, name), "utf8"));
  if (!isWhoIs(value)) throw new Error(`${name} is not a WhoIs`);
  return value;
}
/** The golden file with other grants in its capability map. */
const granted = (who: WhoIs, grants: unknown[]): WhoIs => ({
  ...who,
  capMap: { ...who.capMap, [FACTORY_CAPABILITY]: grants },
});

/** A directory in which each tailnet user id has the roles given: what `resolve` and `can` say. */
function directory(roles: Record<string, "maintainer" | "viewer" | "admin">): DirectoryView {
  const view = {
    mode: "team",
    // A tailnet user resolves by its stable id, never by its login alone.
    resolve: (identity: { kind: string; login: string; id?: string }): Principal =>
      identity.kind === "tailnet" && identity.id !== undefined && roles[identity.id]
        ? { kind: "user", id: `person.${identity.id}` }
        : { kind: "user", id: `tailnet/${identity.login}` },
    can: (principal: Principal, action: string) => {
      const role = roles[principal.id.replace("person.", "")];
      return action === "read_restricted" ? role === "maintainer" || role === "admin" : !!role;
    },
  };
  return view as unknown as DirectoryView;
}

const ADDR = "100.64.0.3:51234";
function authenticator(
  answers: Record<string, WhoIs>,
  roles: Record<string, "maintainer" | "viewer" | "admin"> = {},
  keys: NodeKeys = memoryNodeKeys(),
) {
  const asked: string[] = [];
  const whois: NetClient["whois"] = async (addr) => {
    asked.push(addr);
    const who = answers[addr];
    return who
      ? { ok: true, value: who }
      : { ok: false, error: { code: "not_found", message: `no peer at ${addr}`, status: 404 } };
  };
  return {
    asked,
    keys,
    ...tailnetAuthenticator({ whois, directory: () => directory(roles), keys }),
  };
}
const from = (declaredNode: string, remoteAddr = ADDR) =>
  ({ transport: "tailnet", declaredNode, remoteAddr }) as const;

describe("the tailnet authenticator, on WhoIs golden files", () => {
  it("a tagged node with a worker grant is a worker, with the grant's pools and tags", async () => {
    const who = granted(golden("whois-tagged.json"), [
      { role: "worker", pools: ["laptop", "gpu"], tags: ["macos"] },
      { role: "worker", pools: ["gpu"], tags: ["arm64"] },
    ]);
    const auth = authenticator({ [ADDR]: who });
    expect(await auth.authenticate(from("worker-2"))).toEqual({
      ok: true,
      value: {
        transport: "tailnet",
        node: "worker-2",
        key: "nWorker2",
        roles: ["worker"],
        pools: ["laptop", "gpu"],
        tags: ["macos", "arm64"],
        // Its host name and its MagicDNS name, as WhoIs gives them (P2-49).
        tailnetNames: ["worker-2", "worker-2.factory.internal"],
      },
    });
    // WhoIs was asked about the address factory-net reported, nothing the caller said.
    expect(auth.asked).toEqual([ADDR]);
    // The golden file as written: a worker grant that names no pools serves none.
    const bare = authenticator({ [ADDR]: golden("whois-tagged.json") });
    expect(await bare.authenticate(from("worker-2"))).toMatchObject({
      ok: true,
      value: { roles: ["worker"], pools: [], tags: [] },
    });
    // A tagged node may hold a replica grant too.
    const both = authenticator({
      [ADDR]: granted(who, [{ role: "worker", pools: ["laptop"] }, { role: "replica" }]),
    });
    expect(await both.authenticate(from("worker-2"))).toMatchObject({
      ok: true,
      value: { roles: ["worker", "replica"], pools: ["laptop"] },
    });
  });

  it("a tagged node without a grant is refused", async () => {
    for (const grants of [
      [],
      [{ role: "operator" }],
      [{ role: "worker", pools: "laptop" }],
      ["worker"],
    ]) {
      const auth = authenticator({ [ADDR]: granted(golden("whois-tagged.json"), grants) });
      const refused = await auth.authenticate(from("worker-2"));
      expect(refused).toMatchObject({ ok: false, error: { code: "forbidden" } });
      // A node that was refused has bound nothing.
      expect(await auth.keys.list()).toEqual([]);
    }
    const none = { ...golden("whois-tagged.json"), capMap: {} };
    expect(await authenticator({ [ADDR]: none }).authenticate(from("worker-2"))).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
  });

  it("a person's node is a replica when its owner is a maintainer, and refused when its owner is a viewer", async () => {
    // The golden file's `operator` grant isn't a node role: it grants nothing here.
    const who = golden("whois-user.json");
    if (who.kind !== "user") throw new Error("expected a person's node");
    const maintainer = authenticator({ [ADDR]: who }, { [who.user.id]: "maintainer" });
    expect(await maintainer.authenticate(from("alice-laptop"))).toEqual({
      ok: true,
      value: {
        transport: "tailnet",
        node: "alice-laptop",
        key: "nAlice",
        roles: ["replica"],
        owner: { kind: "user", id: `person.${who.user.id}` },
        tailnetNames: ["alice-laptop", "alice-laptop.factory.internal"],
      },
    });
    const viewer = authenticator({ [ADDR]: who }, { [who.user.id]: "viewer" });
    expect(await viewer.authenticate(from("alice-laptop"))).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    // Someone the directory doesn't know holds nothing.
    expect(await authenticator({ [ADDR]: who }).authenticate(from("alice-laptop"))).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    // A viewer's laptop with a worker grant is a worker, and still no replica.
    const laptop = authenticator(
      { [ADDR]: granted(who, [{ role: "worker", pools: ["laptop"], tags: ["macos"] }]) },
      { [who.user.id]: "viewer" },
    );
    expect(await laptop.authenticate(from("alice-laptop"))).toMatchObject({
      ok: true,
      value: { roles: ["worker"], pools: ["laptop"], owner: { id: `person.${who.user.id}` } },
    });
  });

  it("a replica grant on a person's node gives nothing without the owner's current read_restricted; on a tagged node the grant is enough", async () => {
    const who = golden("whois-user.json");
    if (who.kind !== "user") throw new Error("expected a person's node");
    const replicaGrant = granted(who, [{ role: "replica" }]);
    // A viewer's own machine, and one whose owner the directory doesn't know: no full log.
    for (const roles of [{ [who.user.id]: "viewer" as const }, {}])
      expect(
        await authenticator({ [ADDR]: replicaGrant }, roles).authenticate(from("alice-laptop")),
      ).toMatchObject({ ok: false, error: { code: "forbidden" } });
    // With a worker grant beside it, the machine is a worker and nothing more.
    const both = granted(who, [{ role: "replica" }, { role: "worker", pools: ["laptop"] }]);
    const viewer = await authenticator({ [ADDR]: both }, { [who.user.id]: "viewer" }).authenticate(
      from("alice-laptop"),
    );
    expect(viewer).toMatchObject({ ok: true, value: { roles: ["worker"], pools: ["laptop"] } });
    // The directory is read on every request: a maintainer made a viewer stops replicating.
    const roles: Record<string, "maintainer" | "viewer"> = { [who.user.id]: "maintainer" };
    const live = authenticator({ [ADDR]: replicaGrant }, roles);
    expect(await live.authenticate(from("alice-laptop"))).toMatchObject({
      ok: true,
      value: { roles: ["replica"] },
    });
    roles[who.user.id] = "viewer";
    expect(await live.authenticate(from("alice-laptop"))).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    // A tagged node has no owner to ask: its grant is its authority.
    const tagged = granted(golden("whois-tagged.json"), [{ role: "replica" }]);
    if (tagged.kind !== "tagged") throw new Error("expected a tagged node");
    expect(
      await authenticator({ [ADDR]: tagged }).authenticate(from(tagged.node.hostName)),
    ).toMatchObject({ ok: true, value: { roles: ["replica"] } });
  });

  it("a declared id that isn't the host name is refused", async () => {
    const who = granted(golden("whois-tagged.json"), [{ role: "worker", pools: ["laptop"] }]);
    const auth = authenticator({ [ADDR]: who });
    for (const declared of ["mini", "worker-2.factory.internal", "Worker-2", "", "worker-2 "]) {
      expect(await auth.authenticate(from(declared)), declared).toMatchObject({
        ok: false,
        error: { code: "forbidden" },
      });
    }
    expect(await auth.keys.list()).toEqual([]);
  });

  it("a second stable key under a bound node id is refused until an admin forgets the node", async () => {
    const who = granted(golden("whois-tagged.json"), [{ role: "worker", pools: ["laptop"] }]);
    const impostor: WhoIs = { ...who, node: { ...who.node, id: "nImpostor" } };
    const elsewhere = "100.64.0.9:40000";
    const auth = authenticator({ [ADDR]: who, [elsewhere]: impostor });
    expect((await auth.authenticate(from("worker-2"))).ok).toBe(true);
    expect(await auth.keys.list()).toEqual([{ node: "worker-2", key: "nWorker2" }]);
    // Another machine that took the host name: same id, another node key.
    const refused = await auth.authenticate(from("worker-2", elsewhere));
    expect(refused).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(!refused.ok && refused.error.message).toContain("bound to another node key");
    // The first machine is still itself.
    expect((await auth.authenticate(from("worker-2"))).ok).toBe(true);
    await auth.keys.forget("worker-2");
    expect(await auth.authenticate(from("worker-2", elsewhere))).toMatchObject({
      ok: true,
      value: { key: "nImpostor" },
    });
    expect((await auth.authenticate(from("worker-2"))).ok).toBe(false);
  });

  it("refuses a caller the transport can't vouch for", async () => {
    const auth = authenticator({});
    // Not through factory-net: no address to ask WhoIs about.
    expect(await auth.authenticate(from("worker-2", ""))).toMatchObject({
      ok: false,
      error: { code: "unauthenticated" },
    });
    expect(
      await auth.authenticate({ transport: "unix", declaredNode: "worker-2", uid: 501 }),
    ).toMatchObject({ ok: false, error: { code: "unauthenticated" } });
    // WhoIs doesn't know the address.
    expect(await auth.authenticate(from("worker-2"))).toMatchObject({
      ok: false,
      error: { code: "unauthenticated" },
    });
    // factory-net itself is down: try again, don't conclude anything about the caller.
    const down = tailnetAuthenticator({
      whois: async () => ({ ok: false, error: { code: "unreachable", message: "no socket" } }),
      directory: () => directory({}),
      keys: memoryNodeKeys(),
    });
    expect(await down.authenticate(from("worker-2"))).toMatchObject({
      ok: false,
      error: { code: "unavailable", retryAfterMs: 1000 },
    });
  });

  it("reads grants from the capability map and nothing else", () => {
    expect(
      nodeGrants({
        [FACTORY_CAPABILITY]: [
          { role: "worker", pools: ["laptop"], tags: ["macos"] },
          { role: "replica" },
          { role: "operator" },
          { role: "worker", pools: [1] },
          null,
          "worker",
        ],
        "example.com/cap/other": [{ role: "worker", pools: ["everything"] }],
      }),
    ).toEqual([{ role: "worker", pools: ["laptop"], tags: ["macos"] }, { role: "replica" }]);
    expect(nodeGrants({})).toEqual([]);
  });
});

describe("the unix authenticator", () => {
  it("takes the declared node id, with the configured roles and the socket owner as its key", async () => {
    const auth = unixAuthenticator({
      roles: ["worker", "replica"],
      pools: ["local"],
      tags: ["macos"],
    });
    expect(
      await auth.authenticate({ transport: "unix", declaredNode: "laptop", uid: 501 }),
    ).toEqual({
      ok: true,
      value: {
        transport: "unix",
        node: "laptop",
        key: "unix:501",
        roles: ["worker", "replica"],
        pools: ["local"],
        tags: ["macos"],
      },
    });
  });

  it("refuses a malformed node id, another transport, and everyone when no role is configured", async () => {
    const auth = unixAuthenticator({ roles: ["replica"] });
    for (const declaredNode of ["", "has space", "x".repeat(64), "../etc"]) {
      expect(await auth.authenticate({ transport: "unix", declaredNode })).toMatchObject({
        ok: false,
        error: { code: "forbidden" },
      });
    }
    expect(await auth.authenticate(from("laptop"))).toMatchObject({
      ok: false,
      error: { code: "unauthenticated" },
    });
    expect(
      await unixAuthenticator({ roles: [] }).authenticate({
        transport: "unix",
        declaredNode: "laptop",
      }),
    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });
});

describe("node key bindings on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sfs-keys-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps the first key across a restart, in a 0600 file", async () => {
    const path = join(dir, "node-keys.json");
    const keys = fileNodeKeys(path);
    expect(await keys.bind("worker-2", "nWorker2")).toBe("nWorker2");
    expect(await keys.bind("worker-2", "nImpostor")).toBe("nWorker2");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // A new process reads what the last one bound.
    const again = fileNodeKeys(path);
    expect(await again.bind("worker-2", "nImpostor")).toBe("nWorker2");
    expect(await again.bind("alice-laptop", "nAlice")).toBe("nAlice");
    expect(await again.list()).toEqual([
      { node: "worker-2", key: "nWorker2" },
      { node: "alice-laptop", key: "nAlice" },
    ]);
    await again.forget("worker-2");
    expect(await fileNodeKeys(path).bind("worker-2", "nImpostor")).toBe("nImpostor");
    // Concurrent binds of one id agree on one key.
    const racing = fileNodeKeys(join(dir, "race.json"));
    const bound = await Promise.all(["a", "b", "c"].map((key) => racing.bind("mini", key)));
    expect(new Set(bound).size).toBe(1);
  });

  it("refuses to treat a damaged file as an empty table", async () => {
    const path = join(dir, "node-keys.json");
    writeFileSync(path, "{ not json");
    const keys = fileNodeKeys(path);
    await expect(keys.bind("worker-2", "nImpostor")).rejects.toThrow();
    writeFileSync(path, JSON.stringify(["worker-2"]));
    await expect(keys.bind("worker-2", "nImpostor")).rejects.toThrow(
      /doesn't hold node key bindings/,
    );
    // Once the file is right again, the same instance reads it.
    writeFileSync(path, JSON.stringify({ "worker-2": "nWorker2" }));
    expect(await keys.bind("worker-2", "nImpostor")).toBe("nWorker2");
  });
});

describe("tailnetNames (P2-49)", () => {
  const node = (hostName: string, name: string) => ({
    node: { id: "n1", hostName, name, tailscaleIPs: [] },
  });

  it("is the host name, then the MagicDNS name, from the golden files", () => {
    expect(tailnetNames(golden("whois-tagged.json"))).toEqual([
      "worker-2",
      "worker-2.factory.internal",
    ]);
    expect(tailnetNames(golden("whois-user.json"))).toEqual([
      "alice-laptop",
      "alice-laptop.factory.internal",
    ]);
  });

  it("lowercases, drops a trailing dot, keeps each once, and drops what isn't a DNS name", () => {
    expect(tailnetNames(node("Worker-2", "Worker-2.Tail0.ts.net."))).toEqual([
      "worker-2",
      "worker-2.tail0.ts.net",
    ]);
    expect(tailnetNames(node("worker-2", "worker-2"))).toEqual(["worker-2"]);
    expect(tailnetNames(node("worker-2", ""))).toEqual(["worker-2"]);
    for (const bad of ["evil.example/x", "a b", "-x", "x-", "a..b", "x:7400", `${"a".repeat(64)}`])
      expect(tailnetNames(node("worker-2", bad))).toEqual(["worker-2"]);
  });
});
