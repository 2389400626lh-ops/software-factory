/**
 * P2-F57: the Connections screen in solo mode, over P2-F47's routes. The owner on loopback sees
 * the servers and connects each with one Connect, using `team` (the one grant this machine's runs
 * use), with no "for me or for the team" choice. With no MCP configured (404) the screen says so
 * and how to add it, and shows no demo data. A blocked run's deep link opens the flow. The solo
 * fixture demo keeps Phase 1's placeholder.
 */
import type { ConnectionsResponse, MeResponse } from "@agentrail/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { ConnectFlowWith } from "../src/components/team/ConnectFlow.tsx";
import { ConnectHere } from "../src/components/team/ConnectHere.tsx";
import { type FactoryClient, NO_MCP } from "../src/data/client.ts";
import { createDemoConnections } from "../src/data/demo/connections.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { AGENT_CAPABILITIES, createHttpClient, V0_CAPABILITIES } from "../src/data/http-client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { actionsOf, soloViewer, type Viewer } from "../src/model/access.ts";
import { connectedText, connectNote, mayConnect } from "../src/model/connections.ts";
import { ConnectionsRoute, ConnectionsScreen } from "../src/screens/ConnectionsScreen.tsx";
import { navItems } from "../src/shell/nav.ts";
import { exampleEvents, exampleInbox, exampleLedger, exampleRuns } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const Provider = FactoryProvider as (p: {
  client: FactoryClient;
  children?: ReactNode;
}) => ReactNode;
const within = (client: unknown, el: ReactNode) =>
  renderToStaticMarkup(createElement(Provider, { client: client as FactoryClient }, el) as never);

/** Solo mode: GET me names the owner, with no team mode and no roles. */
const OWNER: MeResponse = { kind: "user", id: "alice", displayName: "Alice" };

function soloState(mcp: boolean): FakeState {
  return {
    health: { ok: true, version: "0.3.0-test", mode: "local", capabilities: ["agents", "verify"] },
    me: OWNER,
    runs: exampleRuns,
    details: new Map(),
    inbox: exampleInbox,
    ledger: exampleLedger,
    events: exampleEvents,
    ...(mcp ? { soloConnections: createDemoConnections(() => NOW) } : {}),
  };
}

const soloClient = (mcp: boolean) => {
  const server = fakeFetch(soloState(mcp));
  const c = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me: OWNER,
    capabilities: AGENT_CAPABILITIES,
    newKey: () => "key-1",
  });
  return { c, server };
};

const listed = async (c: FactoryClient): Promise<ConnectionsResponse> => {
  const r = await c.listConnections();
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

const screen = (
  c: FactoryClient,
  live: { data?: ConnectionsResponse; error?: string },
  props: { initial?: string; need?: "own" | "team" } = {},
) =>
  within(
    c,
    createElement(ConnectionsScreen, {
      ...props,
      live: { data: live.data, error: live.error, reload: () => {} },
    }),
  );

const teamViewer = (id: string, role: "requester" | "admin"): Viewer => ({
  mode: "team",
  id,
  roles: [role],
  can: actionsOf([role]),
});

/** What only Phase 1's placeholder shows: its fixture integrations and the `r_sre1` demo. */
const DEMO_MARKERS = ["GitHub App", "acme org", "PagerDuty", "checkout latency p99"];

beforeEach(() => FakeEventSource.reset());

describe("solo mode with MCP configured", () => {
  it("the HTTP client asks the server for the connections, and connects through it", async () => {
    const { c, server } = soloClient(true);
    expect(c.viewer().mode).toBe("solo");
    const before = await listed(c);
    expect(before.servers.map((s) => s.name)).toEqual(["github", "linear", "sentry"]);
    expect(before.flows).toEqual(["browser", "device"]);
    expect(before.connections.some((x) => x.server === "sentry")).toBe(false);
    const prompts: unknown[] = [];
    const done = await c.connect({ server: "sentry", scope: "team", flow: "device" }, (p) =>
      prompts.push(p),
    );
    expect(done).toEqual({ ok: true, value: undefined });
    expect(prompts).toEqual([{ url: "https://auth.example.test/device", userCode: "WDJB-MJHT" }]);
    const connect = server.hits.find((h) => h.route === "connect");
    expect(connect?.path).toBe("/api/v0/connections/sentry/team/device");
    const after = await listed(c);
    // One grant, the bot's: the server reports it as both scopes
    expect(
      after.connections
        .filter((x) => x.server === "sentry")
        .map((x) => x.scope)
        .sort(),
    ).toEqual(["own", "team"]);
  });

  it("the screen lists the servers, says this machine's runs use them, and offers one Connect", async () => {
    const { c } = soloClient(true);
    const m = screen(c, { data: await listed(c) });
    for (const name of ["github", "linear", "sentry"]) expect(m).toContain(`data-server="${name}"`);
    expect(m).toContain("MCP servers this machine&#x27;s runs may use");
    expect(m).toContain('data-runs-use="solo"');
    expect(m).toContain("This machine&#x27;s runs use this connection.");
    // github is connected (the bot's grant), shown once, not as "yours" and "the team's"
    expect(m).toContain('data-grant="solo"');
    expect(m).not.toContain('data-grant="own"');
    expect(m).not.toContain('data-grant="team"');
    expect(m).not.toContain("the team&#x27;s");
    expect(m).toContain("Connect sentry");
    // No role line: the owner may connect
    expect(m).not.toContain("needs the admin role");
    expect(m).not.toContain("needs the requester role");
    for (const demo of DEMO_MARKERS) expect(m).not.toContain(demo);
  });

  it("the Connect flow uses the team's grant with no choice, and says what it does", async () => {
    const { c } = soloClient(true);
    const connections = await listed(c);
    const flow = within(c, createElement(ConnectFlowWith, { server: "sentry", connections }));
    expect(flow).toContain('data-connect-scope="team"');
    expect(flow).not.toContain("data-scope-choice");
    expect(flow).not.toContain("For me");
    expect(flow).not.toContain("For the team");
    expect(flow).toContain("This connects sentry on this machine: its runs use this connection.");
    expect(flow).toContain('data-connect-start="browser"');
    expect(flow).toContain('data-connect-start="device"');
    // Even on a server whose runs use their requester's own grant: solo has one grant
    const linear = within(c, createElement(ConnectFlowWith, { server: "linear", connections }));
    expect(linear).toContain('data-connect-scope="team"');
    expect(linear).not.toContain("requester");
  });

  it("after a connect, the server shows as connected", async () => {
    const { c } = soloClient(true);
    const r = await c.connect({ server: "sentry", scope: "team", flow: "browser" }, () => {});
    expect(r.ok).toBe(true);
    const m = screen(c, { data: await listed(c) });
    const sentry = m.slice(m.indexOf('data-server="sentry"'));
    expect(sentry).toContain('data-grant="solo"');
    expect(sentry).toContain("Connect again");
  });

  it("only the team's scope, in solo mode; the copy is this machine's", () => {
    expect(mayConnect(soloViewer("alice"), undefined, "team")).toBe(true);
    expect(mayConnect(soloViewer("alice"), undefined, "own")).toBe(false);
    // Team mode unchanged
    expect(mayConnect(teamViewer("m", "requester"), undefined, "own")).toBe(true);
    expect(mayConnect(teamViewer("m", "requester"), undefined, "team")).toBe(false);
    expect(mayConnect(teamViewer("a", "admin"), undefined, "team")).toBe(true);
    const solo = { server: "sentry", scope: "team" as const, solo: true };
    expect(connectNote({ ...solo, grant: "requester" })).toBe(
      "This connects sentry on this machine: its runs use this connection.",
    );
    expect(connectNote({ ...solo, need: "own" })).toContain("this machine's runs use");
    expect(connectNote({ ...solo, need: "own" })).not.toContain("won't unblock");
    expect(connectedText({ ...solo, need: "own" })).toBe(
      "sentry is connected. This machine's runs use it. The run continues once the factory checks again.",
    );
    expect(connectedText(solo)).toBe("sentry is connected. This machine's runs use it.");
  });

  it("the nav has Connections wherever agents run, solo included", () => {
    const paths = (caps = AGENT_CAPABILITIES) =>
      navItems(caps, soloViewer("alice")).map((n) => n.to);
    expect(paths()).toContain("/connections");
    // A verify-only server runs no agents, so no MCP either
    expect(paths(V0_CAPABILITIES)).not.toContain("/connections");
  });
});

describe("solo mode without MCP configured", () => {
  it("the client says so on the server's 404", async () => {
    const { c, server } = soloClient(false);
    expect(await c.listConnections()).toEqual({ ok: false, error: NO_MCP });
    expect(server.hits.map((h) => h.route)).toEqual(["connections"]);
  });

  it("the screen says so plainly, says how to add it, and shows no demo data", async () => {
    const { c } = soloClient(false);
    const r = await c.listConnections();
    const m = screen(c, { error: r.ok ? undefined : r.error });
    expect(m).toContain("No MCP servers configured");
    expect(m).toContain("data-no-mcp");
    expect(m).toContain("<code>integrations.mcp</code>");
    expect(m).toContain("<code>factory.yaml</code>");
    expect(m).toContain("factory connect &lt;server&gt;");
    expect(m).not.toContain("Couldn&#x27;t load");
    expect(m).not.toContain("data-server=");
    for (const demo of DEMO_MARKERS) expect(m).not.toContain(demo);
  });

  it("a deep link opens no Connect flow there", () => {
    const { c } = soloClient(false);
    const m = screen(c, { error: NO_MCP }, { initial: "sentry", need: "team" });
    expect(m).toContain("No MCP servers configured");
    expect(m).not.toContain("data-connect-state");
  });
});

describe("a blocked run's deep link in solo mode", () => {
  it("opens the flow for its server on the one grant, whatever scope the link names", () => {
    const { c } = soloClient(true);
    for (const scope of ["own", "team"] as const) {
      const m = within(c, createElement(ConnectionsRoute, { connect: "sentry", scope }));
      expect(m).toContain("Connect sentry");
      expect(m).toContain('data-connect-server="sentry"');
      expect(m).toContain('data-connect-scope="team"');
      expect(m).not.toContain("data-scope-choice");
      expect(m).not.toContain("data-team-needed");
      expect(m).toContain("This run is waiting for sentry");
      expect(m).not.toContain("won&#x27;t unblock");
      for (const demo of DEMO_MARKERS) expect(m).not.toContain(demo);
    }
  });

  it("the run's link reaches the route, and says this machine's runs use the connection", async () => {
    const root = createRootRoute({
      component: () =>
        createElement(ConnectHere, { server: "sentry", scope: "own", solo: true } as never),
    });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const markup = renderToString(createElement(RouterProvider, { router } as never));
    const anchor = /<a[^>]*data-connect-here[^>]*>/.exec(markup)?.[0] ?? "";
    const href = /href="([^"]*)"/.exec(anchor)?.[1];
    expect(href?.replace(/&amp;/g, "&")).toBe("/connections?connect=sentry&scope=own");
    expect(markup).toContain("This machine&#x27;s runs use that connection.");
    expect(markup).not.toContain("requester");
  });
});

describe("the fixture demo", () => {
  it("keeps Phase 1's placeholder in solo mode", () => {
    const f = createFixtureClient({ scheduler: manualScheduler() });
    const m = within(f, createElement(ConnectionsRoute, {}));
    expect(m).toContain("GitHub App");
    expect(m).toContain("not connected");
    expect(m).not.toContain("data-server=");
  });

  it("and the team screen in team mode", () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    const m = within(f, createElement(ConnectionsRoute, {}));
    expect(m).not.toContain("GitHub App");
    expect(m).toContain("MCP servers agents may use");
  });
});
