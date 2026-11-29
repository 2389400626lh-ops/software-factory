// TEAM_API_ROUTES.connect and connections (P2-38): P2-29's handler behind the team middleware,
// over the broker's synthetic MCP authorization server (packages/broker/test/oauth-fixture.ts).
import { type ConnectionsResponse, TEAM_API_ROUTES } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { oauthFixture } from "../../broker/test/oauth-fixture.ts";
import type { ConnectionsOptions } from "../src/index.ts";
import { PORT } from "./helpers.ts";
import { ALICE, OWNER_ID, soloApp, type TeamApp, teamApp, teamDirectory } from "./team-app.ts";

const TEAM_BOT = "bot:factory";
const connect = (scope: "own" | "team", server = "tracker") =>
  TEAM_API_ROUTES.connect
    .replace(":server", server)
    .replace(":scope", scope)
    .replace(":flow", "device");

const cleanup: (() => Promise<void>)[] = [];
const apps: TeamApp[] = [];
afterEach(async () => {
  while (apps.length) apps.pop()?.close();
  while (cleanup.length) await cleanup.pop()?.();
});

async function setup(role: Parameters<typeof teamDirectory>[0] = "requester") {
  const f = await oauthFixture(cleanup);
  const changed: string[] = [];
  let beforeStore = () => {};
  const connections: ConnectionsOptions = {
    host: {
      ...f.rt,
      servers: new Map([["tracker", { ...f.config, grant: "requester" }]]),
      async brokerFor(upstream) {
        beforeStore();
        return f.rt.brokerFor(upstream);
      },
    },
    broker: f.broker,
    teamSubject: TEAM_BOT,
    changed: (key) => changed.push(key.subject),
  };
  const app = await teamApp({ connections }, teamDirectory(role));
  apps.push(app);
  return {
    ...app,
    f,
    changed,
    beforeStore(run: () => void) {
      beforeStore = run;
    },
  };
}

const lines = async (response: Response) =>
  (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("connection routes", () => {
  for (const [path, method, allow] of [
    [TEAM_API_ROUTES.factoryMcpSessions, "GET", "POST"],
    [TEAM_API_ROUTES.factoryMcpSessionRevoke, "GET", "POST"],
    [TEAM_API_ROUTES.connections, "DELETE", "GET, HEAD"],
    [connect("own"), "GET", "POST"],
  ] as const) {
    it(`returns 405 with Allow for solo ${method} ${path}`, async () => {
      const response = await soloApp()(path, method);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe(allow);
    });
  }

  it("connects either scope to the team bot in solo mode and answers 404 without a broker", async () => {
    const f = await oauthFixture(cleanup);
    const solo = soloApp({
      connections: {
        host: { ...f.rt, servers: new Map([["tracker", f.config]]) },
        broker: f.broker,
        teamSubject: TEAM_BOT,
      },
    });
    expect(await (await solo(TEAM_API_ROUTES.connections)).json()).toMatchObject({
      flows: ["browser", "device"],
      connections: [],
    });
    expect(await f.broker.preflight(TEAM_BOT, [f.config])).toHaveLength(1);
    expect(await lines(await solo(connect("own"), "POST"))).toContainEqual({ connected: true });
    expect(await f.broker.preflight(TEAM_BOT, [f.config])).toEqual([]);
    expect(await (await solo(TEAM_API_ROUTES.connections)).json()).toMatchObject({
      connections: [{ scope: "own" }, { scope: "team" }],
    });
    // A restarted host can use a broker that retained metadata for this grant.
    const created = "2026-01-01T00:00:00.000Z";
    const restarted = soloApp({
      connections: {
        host: { ...f.rt, servers: new Map([["tracker", f.config]]) },
        teamSubject: TEAM_BOT,
        broker: {
          preflight: f.broker.preflight,
          async connectedAt(key) {
            expect(key).toEqual({
              issuer: f.config.issuer,
              resource: f.config.resource,
              subject: TEAM_BOT,
            });
            return created;
          },
        },
      },
    });
    expect(await (await restarted(TEAM_API_ROUTES.connections)).json()).toMatchObject({
      connections: [
        { scope: "own", connectedAt: created },
        { scope: "team", connectedAt: created },
      ],
    });
    const off = await teamApp();
    apps.push(off);
    expect((await off.peer(TEAM_API_ROUTES.connections)).status).toBe(404);
    expect((await off.peer(connect("own"), { method: "POST" })).status).toBe(404);
  });

  it("offers solo Connect on the coordinator host before the directory exists", async () => {
    const f = await oauthFixture(cleanup);
    const connections: ConnectionsOptions = {
      host: { ...f.rt, servers: new Map([["tracker", f.config]]) },
      broker: f.broker,
      teamSubject: TEAM_BOT,
    };
    const h = await teamApp({ connections }, null);
    apps.push(h);
    const local = (path: string, method = "GET") =>
      h.app.fetch(
        new Request(`http://localhost:${PORT}${path}`, {
          method,
          headers: { host: `localhost:${PORT}`, origin: `http://localhost:${PORT}` },
        }),
      );
    for (const response of [
      await local(TEAM_API_ROUTES.connections),
      await h.owner(TEAM_API_ROUTES.connections),
    ]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        servers: [{ name: "tracker" }],
        flows: ["browser", "device"],
      });
    }
    expect((await h.peer(TEAM_API_ROUTES.connections)).status).toBe(401);
    expect(await lines(await local(connect("own"), "POST"))).toContainEqual({ connected: true });
    h.directory(teamDirectory());
    expect((await local(TEAM_API_ROUTES.connections)).status).toBe(401);
  });

  it("refuses browser consent over the tailnet and allows the person's own device flow", async () => {
    const h = await setup();
    const browser = connect("own").replace(/device$/, "browser");
    const refused = await h.peer(browser, { method: "POST" });
    if (refused.status !== 403) await refused.body?.cancel();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      ok: false,
      code: "flow_unavailable",
      error:
        "Browser sign-in works only on the coordinator's machine. The device flow works anywhere.",
    });
    const before = (await (
      await h.peer(TEAM_API_ROUTES.connections)
    ).json()) as ConnectionsResponse;
    expect(before).toEqual({
      servers: [
        {
          name: "tracker",
          resource: h.f.config.resource,
          scopes: ["read", "write"],
          grant: "requester",
        },
      ],
      connections: [],
      flows: ["device"],
    });
    const response = await h.peer(connect("own"), { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    expect(await lines(response)).toEqual([
      { prompt: { url: `${h.f.config.issuer}/verify`, userCode: "TEST-CODE" } },
      { connected: true },
    ]);
    expect(h.changed).toEqual([`user:${ALICE}`]);
    const after = (await (await h.peer(TEAM_API_ROUTES.connections)).json()) as ConnectionsResponse;
    expect(new Date(after.connections[0]?.connectedAt ?? "").toISOString()).toBe(
      after.connections[0]?.connectedAt,
    );
    expect(after.connections).toEqual([
      {
        server: "tracker",
        resource: h.f.config.resource,
        scope: "own",
        scopes: ["read", "write"],
        connectedAt: expect.any(String),
      },
    ]);
    // Someone else's own connection is not theirs to see.
    const owners = (await (
      await h.owner(TEAM_API_ROUTES.connections)
    ).json()) as ConnectionsResponse;
    expect(owners.connections).toEqual([]);
    expect(owners.flows).toEqual(["browser", "device"]);
  });

  it("offers browser consent to an owner session on loopback", async () => {
    const h = await setup();
    const issued = await h.owner(TEAM_API_ROUTES.loginCode, { method: "POST" });
    const { url } = (await issued.json()) as { url: string };
    const origin = new URL(url).origin;
    const exchange = await h.app.fetch(new Request(url, { headers: { host: new URL(url).host } }));
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0] ?? "";
    const local = (path: string, method = "GET") =>
      h.app.fetch(
        new Request(origin + path, {
          method,
          headers: { host: new URL(url).host, origin, cookie },
        }),
      );
    expect(await (await local(TEAM_API_ROUTES.connections)).json()).toMatchObject({
      flows: ["browser", "device"],
    });
    const consent = await local(connect("own").replace(/device$/, "browser"), "POST");
    const reader = consent.body?.getReader();
    try {
      expect(consent.status).toBe(200);
      const first = await reader?.read();
      expect(new TextDecoder().decode(first?.value)).toContain(`${h.f.config.issuer}/authorize`);
    } finally {
      await reader?.cancel();
    }
  });

  it("takes the permission the scope names, on the owner socket and over the tailnet", async () => {
    const h = await setup("viewer");
    const own = await h.peer(connect("own"), { method: "POST" });
    expect(own.status).toBe(403);
    expect(await own.json()).toMatchObject({ code: "role_required", needs: ["requester"] });
    h.role("requester");
    const team = await h.peer(connect("team"), { method: "POST" });
    expect(team.status).toBe(403);
    expect(await team.json()).toMatchObject({ code: "role_required", needs: ["admin"] });
    // The directory's owner connects the team's, stored under the factory's bot.
    const owner = await h.owner(connect("team"), { method: "POST" });
    expect(await lines(owner)).toContainEqual({ connected: true });
    expect(h.changed).toEqual([TEAM_BOT]);
    expect(await h.f.broker.preflight(TEAM_BOT, [h.f.config])).toEqual([]);
    expect(await h.f.broker.preflight(`user:${OWNER_ID}`, [h.f.config])).toHaveLength(1);
    const seen = (await (await h.peer(TEAM_API_ROUTES.connections)).json()) as ConnectionsResponse;
    expect(seen.connections).toEqual([
      {
        server: "tracker",
        resource: h.f.config.resource,
        scope: "team",
        connectedAt: expect.any(String),
        scopes: ["read", "write"],
      },
    ]);
    expect((await h.peer(connect("own", "unknown"), { method: "POST" })).status).toBe(404);
    expect((await h.peer(connect("own"))).status).toBe(405);
  });

  it("stores nothing when the role is revoked while the person consents", async () => {
    const h = await setup();
    h.beforeStore(() => h.role("viewer"));
    const response = await h.peer(connect("own"), { method: "POST" });
    expect(await lines(response)).toEqual([
      { prompt: { url: `${h.f.config.issuer}/verify`, userCode: "TEST-CODE" } },
      { error: "Connection permission revoked" },
    ]);
    expect(h.changed).toEqual([]);
    expect(await h.f.broker.preflight(`user:${ALICE}`, [h.f.config])).toMatchObject([
      { reason: "needs_connection" },
    ]);
  });
});
