import type { Role } from "@agentrail/contracts";
import type { DirectorySnapshot } from "@agentrail/directory";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import type { TeamOptions } from "@agentrail/server";

const PORT = 7347;
const host = "factory.test";
const addr = "100.64.0.1:4321";
const ownerId = "sam.owner";
const aliceId = "alice.user";
const tailnetIdentity = { kind: "tailnet", id: "2", login: "alice" } as const;

export function makeSnapshot(
  aliceRoles: readonly Role[],
  aliceStatus: "active" | "deactivated" = "active",
): DirectorySnapshot {
  return {
    owner: ownerId,
    users: [
      { id: ownerId, status: "active", roles: ["admin"], identities: [] },
      {
        id: aliceId,
        status: aliceStatus,
        roles: [...aliceRoles],
        identities: [tailnetIdentity],
      },
    ],
    bindings: [],
    groups: [],
  };
}

export function tailnetRequest(path: string, method = "GET", body?: unknown) {
  const origin = `https://${host}`;
  return new Request(origin + path, {
    method,
    headers: {
      host,
      origin,
      [REMOTE_ADDR_HEADER]: addr,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

export function teamConfig(getSnapshot: () => DirectorySnapshot): TeamOptions {
  return {
    node: "coord-1",
    directory: () => getSnapshot(),
    tailnet: {
      stateDir: "/tmp",
      port: PORT,
      tls: "tailnet-cert",
      hosts: [host],
      net: {
        whois: async () => ({
          ok: true as const,
          value: {
            kind: "user" as const,
            node: {
              id: "node-2",
              name: "alice-laptop",
              hostName: "alice-laptop",
              tailscaleIPs: ["100.64.0.1"],
            },
            user: { id: "2", loginName: "alice", displayName: "Alice" },
            tags: [],
            capMap: {},
          },
        }),
        expose: async () => ({
          ok: true as const,
          value: {
            url: `https://${host}`,
            port: PORT,
            target: `127.0.0.1:${PORT}`,
            tls: "tailnet-cert" as const,
          },
        }),
        unexpose: async () => ({ ok: true as const, value: undefined }),
      },
    },
  };
}
