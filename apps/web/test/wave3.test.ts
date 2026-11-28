/**
 * P2-33: connections and the Connect flow, notification settings with web push, and context
 * records, over HTTP (against the fake server, shaped by `TEAM_API_ROUTES` alone) and over the
 * fixtures; the service worker; and solo mode unchanged.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { kindAccess as serviceKindAccess } from "@agentrail/context";
import type { MeResponse, Role } from "@agentrail/contracts";
import { validateRef } from "@agentrail/contracts";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentBadge, RecordBody } from "../src/components/context/ContextBits.tsx";
import { ConnectFlow } from "../src/components/team/ConnectFlow.tsx";
import type { ConnectPrompt, FactoryClient } from "../src/data/client.ts";
import { NO_MCP, NO_TEAM, NOT_FOUND, PUSH_OFF } from "../src/data/client.ts";
import { createDemoConnections } from "../src/data/demo/connections.ts";
import { createDemoContext } from "../src/data/demo/context.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { DEMO_VAPID_KEY } from "../src/data/fixture-team.ts";
import { AGENT_CAPABILITIES, createHttpClient } from "../src/data/http-client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { errorOf } from "../src/data/team-http.ts";
import { actionsOf, type Viewer } from "../src/model/access.ts";
import {
  ENDED_EARLY,
  mayConnect,
  parseConnectLine,
  readConnectStream,
  safeLink,
  serverRows,
  UNSAFE_LINK,
} from "../src/model/connections.ts";
import {
  CONTEXT_KINDS,
  contentOf,
  contextQueryString,
  draftOf,
  emptyDraft,
  kindAccess,
  mayWriteKind,
  parseContextQuery,
  writableKinds,
  writerName,
  writtenByAgent,
} from "../src/model/context.ts";
import {
  base64UrlBytes,
  type PushEnv,
  type PushSub,
  pushAvailability,
  pushState,
  STORAGE_KEY,
  turnOffPush,
  turnOnPush,
} from "../src/model/push.ts";
import { NotificationsScreen } from "../src/screens/NotificationsScreen.tsx";
import { navItems } from "../src/shell/nav.ts";
import { exampleEvents, exampleInbox, exampleLedger, exampleRuns } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const html = (el: ReactNode) => renderToStaticMarkup(el as never);
const Provider = FactoryProvider as (p: {
  client: FactoryClient;
  children?: ReactNode;
}) => ReactNode;
/** Renders `el` inside the app's data provider, over `client`. */
const within = (client: unknown, el: ReactNode) =>
  html(createElement(Provider, { client: client as FactoryClient }, el));

const meOf = (id: string, roles: Role[]): MeResponse => ({
  kind: "user",
  id,
  displayName: id,
  mode: "team",
  roles,
  can: [...actionsOf(roles)],
  via: "tailnet",
});
const viewerOf = (id: string, roles: Role[]): Viewer => ({
  mode: "team",
  id,
  roles,
  can: actionsOf(roles),
});

function state(me: MeResponse, over: Partial<NonNullable<FakeState["team"]>> = {}): FakeState {
  return {
    health: {
      ok: true,
      version: "0.3.0-test",
      mode: "local",
      capabilities: ["agents", "verify"],
      node: { id: "coord", role: "coordinator", epoch: 1 },
    },
    me,
    runs: exampleRuns,
    details: new Map(),
    inbox: exampleInbox,
    ledger: exampleLedger,
    events: exampleEvents,
    team: {
      directory: { view: "public", owner: "u_avery", users: [], groups: [] } as never,
      nodes: [],
      connections: createDemoConnections(() => NOW),
      pushKey: DEMO_VAPID_KEY,
      context: createDemoContext(() => NOW),
      ...over,
    },
  };
}

const client = (s: FakeState) => {
  const server = fakeFetch(s);
  const c = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me: s.me,
    capabilities: AGENT_CAPABILITIES,
    newKey: () => "key-1",
  });
  return { c, server };
};

const ADMIN = meOf("u_avery", ["admin"]);
const REQUESTER = meOf("u_marco", ["requester"]);
const VIEWER = meOf("u_sam", ["viewer"]);

beforeEach(() => FakeEventSource.reset());

/* ------------------------------------------------------------------ solo mode */

describe("solo mode is unchanged, but for connections (P2-F57)", () => {
  it("the HTTP client asks nothing new and answers NO_TEAM", async () => {
    const solo: FakeState = { ...state({ kind: "user", id: "alice" }), team: undefined };
    const { c, server } = client(solo);
    const answers = await Promise.all([
      c.pushKey(),
      c.registerPush({ endpoint: "https://push.example.test/x", keys: { p256dh: "a", auth: "b" } }),
      c.unregisterPush("reg_1"),
      c.searchContext({}),
      c.getContextRecord("ctx_merge_queue"),
      c.createContextRecord({
        kind: "note",
        content: { scope: { level: "team" }, title: "t", body: "b" },
      }),
      c.changeContextRecord("x", { kind: "retire", expect: "sha256:x" }),
    ]);
    for (const a of answers) expect(a).toEqual({ ok: false, error: NO_TEAM });
    expect(server.hits).toEqual([]);
    // Connections are served in solo mode too (P2-F47); with no MCP configured, 404 says so
    expect(await c.listConnections()).toEqual({ ok: false, error: NO_MCP });
    expect(server.hits.map((h) => h.route)).toEqual(["connections"]);
  });

  it("the fixture client answers NO_TEAM too", async () => {
    const f = createFixtureClient({ scheduler: manualScheduler() });
    expect(await f.listConnections()).toEqual({ ok: false, error: NO_TEAM });
    expect(await f.searchContext({})).toEqual({ ok: false, error: NO_TEAM });
    expect(await f.pushKey()).toEqual({ ok: false, error: NO_TEAM });
  });

  it("the nav shows no Context or Notifications, and Connections wherever agents run", () => {
    const paths = (caps = AGENT_CAPABILITIES, v?: Viewer) => navItems(caps, v).map((n) => n.to);
    expect(paths()).not.toContain("/context");
    expect(paths()).not.toContain("/notifications");
    expect(paths()).toContain("/connections");
    expect(paths({ ...AGENT_CAPABILITIES, agents: false })).not.toContain("/connections");
    const team = paths(AGENT_CAPABILITIES, viewerOf("u_sam", ["viewer"]));
    expect(team).toEqual(expect.arrayContaining(["/context", "/notifications", "/connections"]));
  });
});

/* ------------------------------------------------------------------ connections */

describe("connections: who may connect what", () => {
  it("own needs requester, team needs admin, a replica connects nothing", () => {
    const replica = { id: "r", role: "replica" as const, epoch: 1 };
    expect(mayConnect(viewerOf("m", ["requester"]), undefined, "own")).toBe(true);
    expect(mayConnect(viewerOf("m", ["requester"]), undefined, "team")).toBe(false);
    expect(mayConnect(viewerOf("j", ["maintainer"]), undefined, "team")).toBe(false);
    expect(mayConnect(viewerOf("a", ["admin"]), undefined, "team")).toBe(true);
    expect(mayConnect(viewerOf("s", ["viewer"]), undefined, "own")).toBe(false);
    expect(mayConnect(viewerOf("a", ["admin"]), replica, "own")).toBe(false);
    expect(mayConnect({ mode: "solo", id: "a", roles: [] }, undefined, "own")).toBe(false);
  });

  it("omits connection dates for fixture grants, including newly connected servers", () => {
    const demo = createDemoConnections(() => NOW);
    demo.grant({ server: "sentry", scope: "team", flow: "device" }, "u_avery");
    const { connections } = demo.list("u_avery");
    expect(connections).toHaveLength(3);
    for (const connection of connections) expect(connection).not.toHaveProperty("connectedAt");
  });

  it("one row per server, with your grant and the team's", () => {
    const rows = serverRows(createDemoConnections(() => NOW).list("u_avery"));
    expect(rows.map((r) => [r.name, !!r.own, !!r.team])).toEqual([
      ["github", false, true],
      ["linear", true, false],
      ["sentry", false, false],
    ]);
    // Someone else's own connections are never listed
    expect(serverRows(createDemoConnections(() => NOW).list("u_marco"))[1]?.own).toBeUndefined();
  });
});

describe("connect's NDJSON stream", () => {
  const streamOf = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(new TextEncoder().encode(x));
        c.close();
      },
    });

  it("reads lines split across chunks, hands on the prompt, ends on connected", async () => {
    const prompts: ConnectPrompt[] = [];
    const out = await readConnectStream(
      streamOf(
        '{"prompt":{"url":"https://auth.example.test/dev',
        'ice","userCode":"AB-12"}}\n{"conn',
        'ected":true}\n',
      ),
      (p) => prompts.push(p),
    );
    expect(out).toEqual({ ok: true });
    expect(prompts).toEqual([{ url: "https://auth.example.test/device", userCode: "AB-12" }]);
  });

  it("a last line without a newline still counts; an error line is the answer", async () => {
    expect(await readConnectStream(streamOf('{"connected":true}'), () => {})).toEqual({ ok: true });
    expect(await readConnectStream(streamOf('{"error":"access_denied"}\n'), () => {})).toEqual({
      ok: false,
      error: "access_denied",
    });
  });

  it("a stream that ends early failed; junk lines are skipped", async () => {
    expect(await readConnectStream(streamOf("not json\n{}\n"), () => {})).toEqual({
      ok: false,
      error: ENDED_EARLY,
    });
  });

  it("never hands on a link a person shouldn't open", async () => {
    const onPrompt = vi.fn();
    const out = await readConnectStream(
      streamOf('{"prompt":{"url":"javascript:alert(1)"}}\n{"connected":true}\n'),
      onPrompt,
    );
    expect(out).toEqual({ ok: false, error: UNSAFE_LINK });
    expect(onPrompt).not.toHaveBeenCalled();
    expect(safeLink("http://127.0.0.1:9000/cb")).toBe("http://127.0.0.1:9000/cb");
    expect(safeLink("http://auth.example.test/")).toBeUndefined();
    expect(safeLink("https://user:pw@auth.example.test/")).toBeUndefined();
    expect(safeLink("data:text/html,x")).toBeUndefined();
    expect(parseConnectLine('{"prompt":{}}')).toBeUndefined();
  });
});

describe("connections over HTTP", () => {
  it("lists the servers and the grants", async () => {
    const { c, server } = client(state(ADMIN));
    const r = await c.listConnections();
    expect(r.ok && r.value.servers.map((s) => s.name)).toEqual(["github", "linear", "sentry"]);
    expect(server.hits.map((h) => h.route)).toEqual(["connections"]);
  });

  it("connects in the browser: the link, then connected, and the grant is listed", async () => {
    const { c, server } = client(state(REQUESTER));
    const prompts: ConnectPrompt[] = [];
    const r = await c.connect({ server: "sentry", scope: "own", flow: "browser" }, (p) =>
      prompts.push(p),
    );
    expect(r).toEqual({ ok: true, value: undefined });
    expect(prompts[0]?.url).toMatch(/^https:\/\/auth\.example\.test\/authorize/);
    expect(prompts[0]?.userCode).toBeUndefined();
    const hit = server.hits.find((h) => h.route === "connect");
    expect(hit).toMatchObject({ method: "POST", path: "/api/v0/connections/sentry/own/browser" });
    const list = await c.listConnections();
    expect(list.ok && serverRows(list.value).find((x) => x.name === "sentry")?.own).toBeTruthy();
  });

  it("the device flow hands on the code to enter", async () => {
    const { c } = client(state(ADMIN));
    const prompts: ConnectPrompt[] = [];
    await c.connect({ server: "linear", scope: "team", flow: "device" }, (p) => prompts.push(p));
    expect(prompts).toEqual([{ url: "https://auth.example.test/device", userCode: "WDJB-MJHT" }]);
  });

  it("says the refusals in words, and checks the server name before asking", async () => {
    const { c, server } = client(state(REQUESTER));
    expect(await c.connect({ server: "sentry", scope: "team", flow: "browser" }, () => {})).toEqual(
      { ok: false, error: "Your role doesn't allow this: it needs admin" },
    );
    expect(await c.connect({ server: "nope", scope: "own", flow: "browser" }, () => {})).toEqual({
      ok: false,
      error: "unknown MCP server",
    });
    // The broker's own bare refusals, should one reach the browser unwrapped
    expect(errorOf(403, { error: "forbidden" })).toBe("Your role doesn't allow this connection");
    expect(errorOf(404, { error: "unknown_server" })).toBe(
      "This factory has no server by that name",
    );
    const before = server.hits.length;
    const bad = await c.connect({ server: "../users", scope: "own", flow: "browser" }, () => {});
    expect(bad.ok).toBe(false);
    expect(server.hits.length).toBe(before);
  });

  it("reports an error line, and a stream that ends without an answer", async () => {
    const errored = client(state(ADMIN, { connectLines: ['{"error":"The upstream refused"}'] }));
    expect(
      await errored.c.connect({ server: "sentry", scope: "own", flow: "browser" }, () => {}),
    ).toEqual({ ok: false, error: "The upstream refused" });
    const early = client(
      state(ADMIN, { connectLines: ['{"prompt":{"url":"https://auth.example.test/a"}}'] }),
    );
    expect(
      await early.c.connect({ server: "sentry", scope: "own", flow: "browser" }, () => {}),
    ).toEqual({ ok: false, error: ENDED_EARLY });
  });

  it("cancelling ends the attempt", async () => {
    const { c } = client(state(ADMIN, { connectHang: true }));
    const abort = new AbortController();
    const done = c.connect(
      { server: "sentry", scope: "own", flow: "browser" },
      () => abort.abort(),
      abort.signal,
    );
    expect(await done).toEqual({ ok: false, error: "Cancelled" });
  });
});

describe("connections over the fixtures", () => {
  it("plays the prompt, then connected, and lists the grant", async () => {
    const scheduler = manualScheduler();
    const f = createFixtureClient({ scheduler, team: true });
    f.setActingAs("u_marco");
    const prompts: ConnectPrompt[] = [];
    const done = f.connect({ server: "sentry", scope: "own", flow: "browser" }, (p) =>
      prompts.push(p),
    );
    scheduler.advance(0);
    expect(prompts).toHaveLength(1);
    scheduler.advance(2000);
    expect(await done).toEqual({ ok: true, value: undefined });
    const list = await f.listConnections();
    expect(list.ok && serverRows(list.value).find((r) => r.name === "sentry")?.own).toBeTruthy();
  });

  it("refuses a requester the team's connection, and a replica any", async () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    f.setActingAs("u_marco");
    expect(await f.connect({ server: "sentry", scope: "team", flow: "browser" }, () => {})).toEqual(
      {
        ok: false,
        error: "Connecting a server for the whole team needs the admin role",
      },
    );
    const r = createFixtureClient({ scheduler: manualScheduler(), node: "replica" });
    const out = await r.connect({ server: "sentry", scope: "own", flow: "browser" }, () => {});
    expect(out.ok === false && out.error).toMatch(/read-only replica/);
  });
});

describe("the Connect flow component", () => {
  const render = (as: string, node?: "replica", scope?: "own" | "team") => {
    const f = createFixtureClient({
      scheduler: manualScheduler(),
      team: true,
      ...(node ? { node } : {}),
    });
    f.setActingAs(as);
    return within(f, createElement(ConnectFlow, { server: "sentry", ...(scope ? { scope } : {}) }));
  };

  it("offers both scopes to an admin; the code until the list says the browser works here", () => {
    const m = render("u_avery", undefined, "team");
    expect(m).toContain('data-connect-state="idle"');
    expect(m).toContain("For the team");
    // Wave 3b: before the connections list arrives, only the device flow, which works anywhere
    expect(m).not.toContain('data-connect-start="browser"');
    expect(m).toContain('data-connect-start="device"');
  });

  it("offers a requester their own only, and says why", () => {
    const m = render("u_marco");
    expect(m).not.toContain("For the team");
    expect(m).toContain("needs the admin role");
  });

  it("starts on the scope the run needs, and says when only an admin can give it", () => {
    const checked = (m: string) =>
      [...m.matchAll(/<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*>(.*?)<\/button>/g)].map(
        (x) => x[1]?.replace(/<[^>]+>/g, ""),
      );
    // The control draws each label twice (one sizes it): one checked option, starting so
    expect(checked(render("u_avery", undefined, "team"))).toEqual([
      expect.stringMatching(/^For the team/),
    ]);
    // No run to go by (Wave 3b): nothing is chosen for the admin, who picks
    expect(checked(render("u_avery"))).toEqual([]);
    expect(render("u_avery")).toContain("data-scope-choice");
    const requester = render("u_marco", undefined, "team");
    expect(requester).toContain("data-team-needed");
    expect(render("u_avery", undefined, "team")).not.toContain("data-team-needed");
  });

  it("offers a viewer nothing", () => {
    expect(render("u_sam")).toContain('data-connect-state="refused"');
  });
});

/* ------------------------------------------------------------------ web push */

type FakeBrowser = {
  env: PushEnv;
  calls: string[];
  subscription: () => PushSub | null;
  storage: Map<string, string>;
};

function fakeBrowser(over: Partial<PushEnv> = {}, permission: "granted" | "denied" = "granted") {
  const calls: string[] = [];
  const storage = new Map<string, string>();
  let sub: PushSub | null = null;
  let n = 0;
  const makeSub = (key: Uint8Array): PushSub => {
    n++;
    const endpoint = `https://push.example.test/sub/${n}`;
    const s: PushSub = {
      endpoint,
      options: { applicationServerKey: key.slice().buffer },
      toJSON: () => ({ endpoint, keys: { p256dh: "p256dh-test", auth: "auth-test" } }),
      unsubscribe: async () => {
        calls.push(`unsubscribe ${endpoint}`);
        if (sub === s) sub = null;
        return true;
      },
    };
    return s;
  };
  const reg = {
    pushManager: {
      getSubscription: async () => sub,
      subscribe: async (o: { applicationServerKey: Uint8Array }) => {
        calls.push("subscribe");
        sub = makeSub(o.applicationServerKey);
        return sub;
      },
    },
  };
  let perm: "default" | "granted" | "denied" = "default";
  const env: PushEnv = {
    secure: true,
    origin: "https://factory.example.test",
    serviceWorker: {
      register: async (url) => {
        calls.push(`register ${url}`);
        return reg;
      },
      getRegistration: async () => reg,
      ready: async () => reg,
    },
    pushManager: true,
    notification: {
      permission: () => perm,
      requestPermission: async () => {
        calls.push("permission");
        perm = permission;
        return perm;
      },
    },
    storage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v);
      },
      removeItem: (k) => {
        storage.delete(k);
      },
    },
    ...over,
  };
  return { env, calls, subscription: () => sub, storage } satisfies FakeBrowser;
}

describe("web push: where it can work", () => {
  it("says plainly that plain HTTP can't, and names the page", () => {
    const a = pushAvailability(fakeBrowser({ secure: false, origin: "http://mini:7347" }).env);
    expect(a.ok).toBe(false);
    if (a.ok) return;
    expect(a.reason).toBe("insecure");
    expect(a.text).toContain("HTTPS, or localhost");
    expect(a.text).toContain("http://mini:7347");
  });

  it("an iPhone outside the home screen, a browser without push, blocked permission", () => {
    const ios = fakeBrowser({
      serviceWorker: undefined,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    });
    expect(pushAvailability(ios.env)).toMatchObject({ ok: false, reason: "ios_install" });
    expect(pushAvailability(fakeBrowser({ pushManager: false }).env)).toMatchObject({
      reason: "unsupported",
    });
    const denied = fakeBrowser();
    denied.env.notification = {
      permission: () => "denied",
      requestPermission: async () => "denied",
    };
    expect(pushAvailability(denied.env)).toMatchObject({ reason: "denied" });
    expect(pushAvailability(fakeBrowser().env)).toEqual({ ok: true });
  });

  it("decodes the VAPID key for applicationServerKey", () => {
    const key = base64UrlBytes(DEMO_VAPID_KEY);
    expect(key.length).toBe(65);
    expect(key[0]).toBe(4);
  });
});

describe("web push: on and off", () => {
  it("asks permission first, subscribes with the factory's key, registers, keeps the id", async () => {
    const b = fakeBrowser();
    const { c, server } = client(state(REQUESTER));
    const r = await turnOnPush(b.env, c);
    expect(r).toMatchObject({ ok: true, value: { on: true, registrationId: "reg_1" } });
    expect(b.calls).toEqual(["permission", "register /sw.js", "subscribe"]);
    expect(server.hits.map((h) => h.route)).toEqual(["pushKey", "pushSubscriptions"]);
    expect(server.hits[1]?.body).toEqual({
      endpoint: "https://push.example.test/sub/1",
      keys: { p256dh: "p256dh-test", auth: "auth-test" },
    });
    const sub = b.subscription();
    expect(new Uint8Array(sub?.options?.applicationServerKey ?? new ArrayBuffer(0))).toEqual(
      base64UrlBytes(DEMO_VAPID_KEY),
    );
    expect(JSON.parse(b.storage.get(STORAGE_KEY) ?? "{}")).toEqual({
      endpoint: "https://push.example.test/sub/1",
      id: "reg_1",
    });
    expect(await pushState(b.env)).toEqual({
      on: true,
      endpoint: "https://push.example.test/sub/1",
      registrationId: "reg_1",
    });
  });

  it("turns off: unregisters by the kept id, then unsubscribes", async () => {
    const b = fakeBrowser();
    const { c, server } = client(state(REQUESTER));
    await turnOnPush(b.env, c);
    const r = await turnOffPush(b.env, c);
    expect(r).toEqual({ ok: true, value: { on: false } });
    expect(server.pushes.size).toBe(0);
    expect(b.subscription()).toBeNull();
    expect(b.storage.has(STORAGE_KEY)).toBe(false);
    // Already gone at the factory: still off
    expect(await c.unregisterPush("reg_9")).toEqual({ ok: true, value: undefined });
  });

  it("re-subscribes when the factory's key changed", async () => {
    const b = fakeBrowser();
    const s = state(REQUESTER);
    const { c } = client(s);
    await turnOnPush(b.env, c);
    if (s.team) s.team.pushKey = "BBBB";
    const again = await turnOnPush(b.env, c);
    expect(again.ok).toBe(true);
    expect(b.calls.filter((x) => x === "subscribe")).toHaveLength(2);
    expect(b.calls).toContain("unsubscribe https://push.example.test/sub/1");
  });

  it("a factory with push off, blocked permission, a refused registration", async () => {
    const off = client(state(REQUESTER, { pushKey: undefined }));
    expect(await off.c.pushKey()).toEqual({ ok: false, error: PUSH_OFF });
    const b = fakeBrowser();
    expect(await turnOnPush(b.env, off.c)).toEqual({ ok: false, error: PUSH_OFF });
    const blocked = fakeBrowser({}, "denied");
    const r = await turnOnPush(blocked.env, client(state(REQUESTER)).c);
    expect(r.ok === false && r.error).toMatch(/blocked/);
    expect(blocked.calls).toEqual(["permission"]);
    // A registration the server refuses leaves no subscription behind
    const refusing = state(REQUESTER);
    refusing.refuse = {
      routes: ["pushSubscriptions"],
      status: 403,
      error: { ok: false, error: "read-only", code: "read_only_replica" },
    };
    const b2 = fakeBrowser();
    const r2 = await turnOnPush(b2.env, client(refusing).c);
    expect(r2.ok === false && r2.error).toMatch(/read-only replica/);
    expect(b2.subscription()).toBeNull();
  });

  it("the screen says where it can't work instead of offering the switch", () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    const insecure = fakeBrowser({ secure: false, origin: "http://mini:7347" });
    const m = within(f, createElement(NotificationsScreen, { env: insecure.env }));
    expect(m).toContain('data-push="insecure"');
    expect(m).toContain("HTTPS, or localhost");
    expect(m).not.toContain("data-push-on");
    const ok = within(f, createElement(NotificationsScreen, { env: fakeBrowser().env }));
    expect(ok).toContain("data-push-on");
    const solo = within(
      createFixtureClient({ scheduler: manualScheduler() }),
      createElement(NotificationsScreen, { env: fakeBrowser().env }),
    );
    expect(solo).toContain("This factory runs solo");
  });
});

describe("the service worker", () => {
  const source = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
  const load = () => {
    const listeners = new Map<string, (e: unknown) => void>();
    const shown: {
      title: string;
      options: { body: string; tag: string; data: { path: string } };
    }[] = [];
    const opened: string[] = [];
    const self = {
      location: { origin: "https://factory.example.test" },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => {},
      registration: {
        showNotification: async (title: string, options: never) => {
          shown.push({ title, options });
        },
      },
      clients: {
        claim: async () => {},
        matchAll: async () => [],
        openWindow: async (url: string) => {
          opened.push(url);
        },
      },
    };
    new Function("self", source)(self);
    const fire = async (type: string, event: Record<string, unknown>) => {
      let wait: Promise<unknown> = Promise.resolve();
      listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => (wait = p) });
      await wait;
    };
    return { fire, shown, opened };
  };
  const data = (v: unknown) => ({ json: () => v });

  it("shows the kind of item and the run, never more, and opens the run", async () => {
    const sw = load();
    await sw.fire("push", { data: data({ runId: "r_a20", itemId: "i_1", kind: "blocked" }) });
    expect(sw.shown[0]).toMatchObject({
      title: "A run is blocked",
      options: { tag: "i_1", data: { path: "/runs/r_a20" } },
    });
    await sw.fire("notificationclick", {
      notification: { close: () => {}, data: { path: "/runs/r_a20" } },
    });
    expect(sw.opened).toEqual(["https://factory.example.test/runs/r_a20"]);
  });

  it("drops what doesn't check, and never opens another origin", async () => {
    const sw = load();
    await sw.fire("push", { data: data({ runId: "../x", kind: "<b>" }) });
    expect(sw.shown[0]).toMatchObject({
      title: "The factory needs you",
      options: { data: { path: "/" } },
    });
    await sw.fire("push", { data: { json: () => JSON.parse("not json") } });
    expect(sw.shown).toHaveLength(2);
    await sw.fire("notificationclick", {
      notification: { close: () => {}, data: { path: "//evil.example.test/" } },
    });
    expect(sw.opened).toEqual(["https://factory.example.test/"]);
  });
});

/* ------------------------------------------------------------------ context records */

describe("context: who may write what", () => {
  it("matches the context service's mapping (P2-28's kindAccess)", () => {
    for (const k of CONTEXT_KINDS) expect(kindAccess(k)).toBe(serviceKindAccess(k));
  });

  it("a requester writes notes; a maintainer everything; a viewer and a replica nothing", () => {
    const replica = { id: "r", role: "replica" as const, epoch: 1 };
    expect(writableKinds(viewerOf("m", ["requester"]), undefined)).toEqual(["note"]);
    expect(writableKinds(viewerOf("j", ["maintainer"]), undefined)).toEqual(CONTEXT_KINDS);
    expect(writableKinds(viewerOf("s", ["viewer"]), undefined)).toEqual([]);
    expect(mayWriteKind(viewerOf("j", ["maintainer"]), replica, "note")).toBe(false);
  });

  it("an agent's write is marked as one; names read as people", () => {
    expect(writtenByAgent({ by: "agent:implement" })).toBe(true);
    expect(writtenByAgent({ by: "user:u_jun", runId: "r_a04" })).toBe(true);
    expect(writtenByAgent({ by: "user:u_jun" })).toBe(false);
    const names = new Map([["u_jun", "Jun Kato"]]);
    expect(writerName("user:u_jun", names)).toBe("Jun Kato");
    expect(writerName("agent:implement", names)).toBe("an agent (implement)");
    expect(writerName("user:u_x", names)).toBe("u_x");
    const badge = html(createElement(AgentBadge, { info: { by: "agent:implement" } }));
    expect(badge).toContain("written by an agent");
    expect(html(createElement(AgentBadge, { info: { by: "user:u_jun" } }))).toBe("");
  });

  it("an agent's body is text: no HTML, and only safe links", () => {
    const m = html(
      createElement(RecordBody, {
        text: "<img src=x onerror=alert(1)> [x](javascript:alert(1)) [ok](https://example.test)",
      }),
    );
    expect(m).not.toContain("<img");
    expect(m).not.toContain("javascript:");
    expect(m).toContain('href="https://example.test"');
  });
});

describe("context: the form", () => {
  it("turns the draft into content, and says what is missing", () => {
    const d = { ...emptyDraft("runbook"), title: " Rotate ", body: "1. Do it" };
    expect(contentOf(d)).toEqual({
      ok: true,
      content: { scope: { level: "team" }, title: "Rotate", body: "1. Do it" },
    });
    expect(contentOf({ ...d, title: "" })).toEqual({ ok: false, error: "Give the record a title" });
    expect(contentOf({ ...d, level: "repository", repository: "nope" }).ok).toBe(false);
    expect(contentOf({ ...d, level: "paths", repository: "acme/shop", paths: "" }).ok).toBe(false);
    const paths = contentOf({
      ...d,
      level: "paths",
      repository: "acme/shop",
      paths: "billing/**\n web/*.ts, ",
      tags: ["a", "a", " b "],
    });
    expect(paths.ok && paths.content).toEqual({
      scope: { level: "paths", repository: "acme/shop", paths: ["billing/**", "web/*.ts"] },
      title: "Rotate",
      body: "1. Do it",
      tags: ["a", "b"],
    });
    if (paths.ok) {
      const v = validateRef("events.schema.json#/$defs/ContextRecordContent", paths.content);
      expect(v.ok).toBe(true);
    }
  });

  it("a revision keeps what the form doesn't edit: relations and the run", () => {
    const c = createDemoContext(() => NOW).record("ctx_invites_v2");
    if (!c) throw new Error("no record");
    const out = contentOf(draftOf(c.record.kind, c.record.content), c.record.content);
    expect(out.ok && out.content.relations).toEqual([
      { type: "supersedes", target: "ctx_invites_v1" },
    ]);
  });

  it("writes the search as the route's query, repeatable keys repeated", () => {
    const q = {
      kind: ["note" as const, "decision" as const],
      tag: ["ci"],
      path: ["billing/**"],
      repo: "acme/shop",
      level: "paths" as const,
      run: "r_a04",
      q: " flaky test ",
      retired: true,
      superseded: true,
      limit: 500,
      cursor: "20",
    };
    const s = contextQueryString(q);
    expect(s).toBe(
      "?kind=note&kind=decision&path=billing%2F**&tag=ci&repo=acme%2Fshop&level=paths&run=r_a04&q=flaky+test&retired=true&superseded=true&limit=100&cursor=20",
    );
    expect(parseContextQuery(new URLSearchParams(s.slice(1)))).toEqual({
      ...q,
      q: "flaky test",
      limit: 100,
    });
    expect(contextQueryString({})).toBe("");
  });
});

describe("context: the demo records", () => {
  it("are valid content, in the API's shapes", () => {
    const ctx = createDemoContext(() => NOW);
    const all = ctx.search({ retired: true, superseded: true, limit: 100 });
    expect(all.hits.length).toBe(8);
    for (const h of all.hits) {
      const r = ctx.record(h.id);
      const v = validateRef("events.schema.json#/$defs/ContextRecordContent", r?.record.content);
      expect(v.ok, h.id).toBe(true);
      expect(r?.record.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it("leave out retired and superseded records unless asked; filter; page", () => {
    const ctx = createDemoContext(() => NOW);
    const ids = (q: Parameters<typeof ctx.search>[0]) => ctx.search(q).hits.map((h) => h.id);
    expect(ids({})).not.toContain("ctx_use_yarn");
    expect(ids({})).not.toContain("ctx_invites_v1");
    expect(ids({ retired: true })).toContain("ctx_use_yarn");
    expect(ids({ superseded: true })).toContain("ctx_invites_v1");
    expect(ids({ kind: ["runbook"] })).toEqual(["ctx_rotate_webhook"]);
    expect(ids({ q: "flakes" })).toEqual(["ctx_flaky_checkout"]);
    expect(ids({ run: "r_a08" })).toEqual(["ctx_summary_r_a08"]);
    expect(ids({ tag: ["merge", "ci"] })).toEqual(["ctx_merge_queue"]);
    const first = ctx.search({ limit: 2 });
    expect(first.hits).toHaveLength(2);
    expect(first.next).toBe("2");
    expect(ctx.search({ limit: 2, cursor: first.next }).hits[0]?.id).not.toBe(first.hits[0]?.id);
  });
});

describe("context over HTTP", () => {
  it("searches with the filters on the query string", async () => {
    const { c, server } = client(state(VIEWER));
    const r = await c.searchContext({ kind: ["note"], q: "flakes" });
    expect(r.ok && r.value.hits.map((h) => h.id)).toEqual(["ctx_flaky_checkout"]);
    expect(r.ok && r.value.hits[0]?.written.by).toBe("agent:implement");
    expect(server.hits[0]?.route).toBe("context");
  });

  it("reads a record with its revisions, oldest first; a missing one is NOT_FOUND", async () => {
    const { c } = client(state(VIEWER));
    const r = await c.getContextRecord("ctx_merge_queue");
    expect(r.ok && r.value.revisions.map((x) => x.revision)).toEqual([1, 2]);
    expect(await c.getContextRecord("ctx_nope")).toEqual({ ok: false, error: NOT_FOUND });
  });

  it("creates, revises and retires, naming the digest read", async () => {
    const { c, server } = client(state(meOf("u_jun", ["maintainer"])));
    const made = await c.createContextRecord({
      kind: "decision",
      content: { scope: { level: "team" }, title: "Use bun", body: "Install with bun." },
    });
    if (!made.ok) throw new Error(made.error);
    expect(made.value).toMatchObject({ recordId: "ctx_n01", revision: 1 });
    expect(server.hits.at(-1)?.headers["idempotency-key"]).toBe("key-1");
    const revised = await c.changeContextRecord("ctx_n01", {
      kind: "revise",
      expect: made.value.digest,
      content: { scope: { level: "team" }, title: "Use bun", body: "Install with bun 1.4." },
    });
    if (!revised.ok) throw new Error(revised.error);
    expect(revised.value.revision).toBe(2);
    const retired = await c.changeContextRecord("ctx_n01", {
      kind: "retire",
      expect: revised.value.digest,
      reason: "Superseded by the toolchain doc",
    });
    expect(retired.ok).toBe(true);
    const r = await c.getContextRecord("ctx_n01");
    expect(r.ok && r.value.record).toMatchObject({
      status: "retired",
      retiredReason: "Superseded by the toolchain doc",
      written: { by: "user:u_jun" },
    });
  });

  it("a stale revision is refused with the current digest, and a clear message", async () => {
    const s = state(meOf("u_jun", ["maintainer"]));
    const { c } = client(s);
    const read = await c.getContextRecord("ctx_merge_queue");
    if (!read.ok) throw new Error(read.error);
    s.team?.context?.simulateEdit("ctx_merge_queue", "user:u_avery");
    const now = await c.getContextRecord("ctx_merge_queue");
    if (!now.ok) throw new Error(now.error);
    const w = await c.changeContextRecord("ctx_merge_queue", {
      kind: "retire",
      expect: read.value.record.digest,
    });
    expect(w).toEqual({
      ok: false,
      error: expect.stringContaining("Someone changed this record after you opened it"),
      stale: { current: now.value.record.digest },
    });
    expect(!w.ok && w.error).toContain("Nothing was saved");
  });

  it("says a role refusal in the viewer's words", async () => {
    const { c } = client(state(REQUESTER));
    const w = await c.createContextRecord({
      kind: "decision",
      content: { scope: { level: "team" }, title: "x", body: "y" },
    });
    expect(w).toEqual({ ok: false, error: "Your role doesn't allow this: it needs maintainer" });
    const note = await c.createContextRecord({
      kind: "note",
      content: { scope: { level: "team" }, title: "x", body: "y" },
    });
    expect(note.ok).toBe(true);
  });
});

describe("context over the fixtures", () => {
  it("checks the role and the replica, and goes stale when someone else revises", async () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    f.setActingAs("u_priya");
    const no = await f.createContextRecord({
      kind: "convention",
      content: { scope: { level: "team" }, title: "x", body: "y" },
    });
    expect(no).toEqual({ ok: false, error: "Writing a convention needs the maintainer role" });
    f.setActingAs("u_avery");
    const read = await f.getContextRecord("ctx_merge_queue");
    if (!read.ok) throw new Error(read.error);
    expect(f.simulateContextEdit("ctx_merge_queue")).toBe(true);
    const w = await f.changeContextRecord("ctx_merge_queue", {
      kind: "revise",
      expect: read.value.record.digest,
      content: read.value.record.content,
    });
    expect(w.ok === false && w.stale?.current).toMatch(/^sha256:/);
    const replica = createFixtureClient({ scheduler: manualScheduler(), node: "replica" });
    const r = await replica.createContextRecord({
      kind: "note",
      content: { scope: { level: "team" }, title: "x", body: "y" },
    });
    expect(r.ok === false && r.error).toMatch(/read-only replica/);
  });
});
