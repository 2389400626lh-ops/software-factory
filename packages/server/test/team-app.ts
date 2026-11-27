// A team-mode app for the Wave 3 routes (P2-38): a directory the test changes, a tailnet caller
// whose WhoIs reply follows factory-net's golden (`whois-user.json`), and the owner socket.
// Synthetic directory, per ADR-0015 and schemas/v1beta1/user.schema.json.
import { readFile } from "node:fs/promises";
import type { Role } from "@agentrail/contracts";
import type { DirectorySnapshot } from "../../directory/src/index.ts";
import { isWhoIs, REMOTE_ADDR_HEADER, type WhoIs } from "../../net/src/index.ts";
import { type AppOptions, createApp, memorySource, type TeamOptions } from "../src/index.ts";
import { demoEvents, OWNER, PORT } from "./helpers.ts";

export const HOST = "factory.test";
export const OWNER_ID = "sam.owner";
/** The tailnet caller: WhoIs user 2 (`alice`), bound to this directory user. */
export const ALICE = "alice.chen";
const ADDR = "100.64.0.1:1234";

export function teamDirectory(role: Role = "viewer"): DirectorySnapshot {
  return {
    owner: OWNER_ID,
    users: [
      { id: OWNER_ID, status: "active", roles: ["admin"], identities: [] },
      {
        id: ALICE,
        status: "active",
        roles: [role],
        identities: [{ kind: "tailnet", id: "2", login: "alice" }],
      },
    ],
    bindings: [],
    groups: [],
  };
}

async function whois(): Promise<WhoIs> {
  const value: unknown = JSON.parse(
    await readFile(
      new URL("../../../go/factory-net/internal/api/testdata/whois-user.json", import.meta.url),
      "utf8",
    ),
  );
  if (!isWhoIs(value)) throw new Error("invalid WhoIs golden");
  return value;
}

export type TeamApp = Awaited<ReturnType<typeof teamApp>>;

/** `options` are the app's; `solo` gives the app no directory (team options, no snapshot). */
export async function teamApp(
  options: Partial<AppOptions> = {},
  initial: DirectorySnapshot | null = teamDirectory(),
) {
  const who = await whois();
  let snapshot = initial;
  const team: TeamOptions = {
    node: "factory",
    directory: () => snapshot,
    tailnet: {
      stateDir: "/tmp",
      hosts: [HOST],
      port: 443,
      tls: "tailnet-cert",
      net: {
        whois: async () => ({ ok: true as const, value: who }),
        expose: async (req) => ({ ok: true, value: { ...req, tls: "tailnet-cert" } }),
        unexpose: async () => ({ ok: true, value: undefined }),
      },
    },
  };
  const app = createApp({
    source: memorySource(demoEvents()),
    version: "test",
    me: OWNER,
    port: () => PORT,
    team,
    ...options,
  });
  function call(
    listener: "tailnet" | "owner_socket",
    path: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const origin = listener === "tailnet" ? `https://${HOST}` : "http://localhost";
    const headers: Record<string, string> = {
      host: new URL(origin).host,
      origin,
      ...(listener === "tailnet" ? { [REMOTE_ADDR_HEADER]: ADDR } : {}),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    };
    return app.fetchOn(listener)(
      new Request(origin + path, {
        method: init.method ?? "GET",
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    );
  }
  return {
    app,
    /** As alice, over the tailnet. */
    peer: (path: string, init?: Parameters<typeof call>[2]) => call("tailnet", path, init),
    /** As the directory's owner, on the owner socket. */
    owner: (path: string, init?: Parameters<typeof call>[2]) => call("owner_socket", path, init),
    role(r: Role) {
      snapshot = teamDirectory(r);
    },
    directory(s: DirectorySnapshot | null) {
      snapshot = s;
    },
    close: () => app.closeStreams(),
  };
}

/** The app with no team options at all: solo mode as Phase 1 had it. */
export function soloApp(options: Partial<AppOptions> = {}) {
  const app = createApp({
    source: memorySource(demoEvents()),
    version: "test",
    me: OWNER,
    port: () => PORT,
    ...options,
  });
  return (path: string, method = "GET", body?: unknown) =>
    app.fetch(
      new Request(`http://127.0.0.1:${PORT}${path}`, {
        method,
        headers: {
          host: `127.0.0.1:${PORT}`,
          origin: `http://127.0.0.1:${PORT}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
}
