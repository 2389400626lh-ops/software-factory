/**
 * P2-F52: the web app's Wave 3b fixes for P2-R3c.
 *
 * - H1: the browser sign-in only where `ConnectionsResponse.flows` lists it; a refused one (403)
 *   goes on with the device flow.
 * - H2, M2: whose grant a run needs from `blocked.connectionScope`, never its sentence; deep links
 *   carry it; the copy says when a connection won't unblock the run; no run, no preset choice.
 * - H3: after a stale context write, no new write until the current revision shows, then exactly
 *   its digest; every field it replaces shown.
 * - M1: same-origin Home Screen installation metadata.
 * - M3: turning push off checks the browser really unsubscribed; on load the factory's side is
 *   reconciled.
 * - L1: the service worker checks where a click goes after parsing.
 *
 * The modules under test are imported whole, so each case names what it needs and fails on its
 * own where that is missing.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  InboxItem as ApiInboxItem,
  ConnectionsResponse,
  MeResponse,
  Role,
} from "@agentrail/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import * as CurrentRevisionModule from "../src/components/context/CurrentRevision.tsx";
import { RecordForm } from "../src/components/context/RecordForm.tsx";
import * as ConnectFlowModule from "../src/components/team/ConnectFlow.tsx";
import * as ConnectHereModule from "../src/components/team/ConnectHere.tsx";
import type { FactoryClient } from "../src/data/client.ts";
import * as clientModule from "../src/data/client.ts";
import { toInboxItem, toRunDetail, toRunEvent, toRunSummary } from "../src/data/contract-map.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { createDemoConnections } from "../src/data/demo/connections.ts";
import { createDemoContext } from "../src/data/demo/context.ts";
import { demoRuns, type Log, OWNER, phase2Runs } from "../src/data/demo/scenarios.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { DEMO_VAPID_KEY } from "../src/data/fixture-team.ts";
import { AGENT_CAPABILITIES, createHttpClient } from "../src/data/http-client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { actionsOf } from "../src/model/access.ts";
import * as connections from "../src/model/connections.ts";
import * as context from "../src/model/context.ts";
import type { PushEnv, PushSub } from "../src/model/push.ts";
import * as push from "../src/model/push.ts";
import type { BlockedInfo } from "../src/model/types.ts";
import { exampleEvents, exampleInbox, exampleLedger, exampleRuns } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";

/* ------------------------------------------------------------------ harness */

const html = (el: ReactNode) => renderToStaticMarkup(el as never);
const Provider = FactoryProvider as (p: {
  client: FactoryClient;
  children?: ReactNode;
}) => ReactNode;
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

type Flows = ("browser" | "device")[];

function state(me: MeResponse, flows?: Flows): FakeState {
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
      connections: createDemoConnections(() => NOW, flows ? { flows } : {}),
      pushKey: DEMO_VAPID_KEY,
      context: createDemoContext(() => NOW),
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

beforeEach(() => FakeEventSource.reset());

const team = (as: string, over: { connectFlows?: Flows } = {}) => {
  const f = createFixtureClient({ scheduler: manualScheduler(), team: true, ...over });
  f.setActingAs(as);
  return f;
};

/** The connections list as the factory would send it, with Wave 3b's fields. */
const listOf = (over: Partial<ConnectionsResponse> = {}): ConnectionsResponse => ({
  servers: [
    { name: "sentry", resource: "https://mcp.sentry.example.test/mcp", scopes: ["event:read"] },
    {
      name: "linear",
      resource: "https://mcp.linear.example.test/sse",
      scopes: ["read"],
      grant: "requester",
    },
  ],
  connections: [],
  ...over,
});

type FlowProps = {
  server: string;
  scope?: "own" | "team";
  requesterId?: string;
  connections: ConnectionsResponse | undefined;
};
const flowWith = (f: unknown, props: FlowProps) => {
  const C = (ConnectFlowModule as Record<string, unknown>).ConnectFlowWith;
  if (typeof C !== "function") throw new Error("no ConnectFlowWith");
  return within(f, createElement(C as (p: FlowProps) => ReactNode, props));
};

/* ------------------------------------------------------------------ H1 */

describe("R3c H1: the browser sign-in only where it can finish", () => {
  it("reads the flows the factory lists; none listed is both, none loaded is the code", () => {
    expect(connections.connectFlows(listOf({ flows: ["device"] }))).toEqual(["device"]);
    expect(connections.connectFlows(listOf())).toEqual(["browser", "device"]);
    expect(connections.connectFlows(undefined)).toEqual(["device"]);
  });

  it("over HTTP: a teammate's browser is told device only, and refused the browser flow", async () => {
    const { c } = client(state(ADMIN, ["device"]));
    const list = await c.listConnections();
    expect(list.ok && list.value.flows).toEqual(["device"]);
    const refused = await c.connect({ server: "sentry", scope: "team", flow: "browser" }, () => {});
    expect(refused).toEqual({ ok: false, error: clientModule.BROWSER_FLOW_REFUSED });
    // The flow goes on with the code, which works from anywhere and connects
    const next = connections.afterAttempt("browser", refused);
    expect(next).toEqual({ at: "fallback", flow: "device" });
    const prompts: unknown[] = [];
    const done = await c.connect({ server: "sentry", scope: "team", flow: "device" }, (p) =>
      prompts.push(p),
    );
    expect(done).toEqual({ ok: true, value: undefined });
    expect(prompts).toEqual([{ url: "https://auth.example.test/device", userCode: "WDJB-MJHT" }]);
    const after = await c.listConnections();
    expect(after.ok && after.value.connections.some((x) => x.server === "sentry")).toBe(true);
  });

  it("a role refusal on the browser flow stays a role refusal, not a fallback", async () => {
    const { c } = client(state(REQUESTER, ["device"]));
    const r = await c.connect({ server: "sentry", scope: "team", flow: "browser" }, () => {});
    expect(r.ok === false && r.error).toMatch(/admin/);
    expect(r.ok === false && r.error).not.toBe(clientModule.BROWSER_FLOW_REFUSED);
    expect(connections.afterAttempt("browser", r as never).at).toBe("failed");
    expect(
      connections.afterAttempt("device", {
        ok: false,
        error: clientModule.BROWSER_FLOW_REFUSED,
      }).at,
    ).toBe("failed");
  });

  it("drops flows and grants it doesn't know", async () => {
    const s = state(ADMIN);
    const real = s.team?.connections;
    if (!real || !s.team) throw new Error("no connections");
    s.team.connections = {
      ...real,
      list: (id) => ({
        ...real.list(id),
        flows: ["browser", "carrier-pigeon"] as never,
        servers: [
          { name: "x", resource: "https://x.example.test/", scopes: [], grant: "w" as never },
        ],
      }),
    };
    const list = await client(s).c.listConnections();
    expect(list.ok && list.value.flows).toEqual(["browser"]);
    expect(list.ok && list.value.servers[0]).toEqual({
      name: "x",
      resource: "https://x.example.test/",
      scopes: [],
    });
  });

  it("the fixtures play it too: a browser elsewhere is refused the browser flow", async () => {
    const f = team("u_avery", { connectFlows: ["device"] });
    const list = await f.listConnections();
    expect(list.ok && list.value.flows).toEqual(["device"]);
    expect(await f.connect({ server: "sentry", scope: "team", flow: "browser" }, () => {})).toEqual(
      {
        ok: false,
        error: clientModule.BROWSER_FLOW_REFUSED,
      },
    );
  });

  it("the component offers 'in this browser' only when the factory lists it", () => {
    const elsewhere = flowWith(team("u_avery"), {
      server: "sentry",
      scope: "team",
      connections: listOf({ flows: ["device"] }),
    });
    expect(elsewhere).not.toContain('data-connect-start="browser"');
    expect(elsewhere).toContain('data-connect-start="device"');
    expect(elsewhere).toContain("data-browser-elsewhere");
    const here = flowWith(team("u_avery"), {
      server: "sentry",
      scope: "team",
      connections: listOf({ flows: ["browser", "device"] }),
    });
    expect(here).toContain('data-connect-start="browser"');
    expect(here).toContain("in this browser");
    expect(here).not.toContain("data-browser-elsewhere");
  });
});

/* ------------------------------------------------------------------ H2, M2 */

const backend = () => {
  const log: Log = { next: 1 };
  return createDemoBackend({
    now: () => NOW,
    log,
    runs: [...demoRuns(NOW, log), ...phase2Runs(NOW, log)],
  });
};

const blockedItem = (connectionScope: "own" | "team" | undefined, why: string): ApiInboxItem => {
  const base = exampleInbox.find((i) => "blocked" in i);
  if (!base || !("blocked" in base)) throw new Error("no blocked item in the examples");
  return {
    ...base,
    why,
    blocked: {
      reason: "needs_connection",
      connection: "sentry",
      ...(connectionScope ? { connectionScope } : {}),
    },
  } as ApiInboxItem;
};

describe("R3c H2, M2: whose grant a run needs, from the block", () => {
  it("the Inbox reads the structured scope, not a sentence naming both", () => {
    // Crafted text with both markers: the team's first, as the old parser preferred
    const why = "implement needs sentry for bot:acme (or so says for user:u_marco)";
    const own = toInboxItem(blockedItem("own", why));
    expect(own.blocked?.connectionScope).toBe("own");
    expect(connections.neededScope(own.blocked)).toBe("own");
    const team = toInboxItem(blockedItem("team", "needs sentry for user:u_marco"));
    expect(connections.neededScope(team.blocked)).toBe("team");
    // Absent is the team's (the contract's default); other blocks need no connection
    expect(connections.neededScope(toInboxItem(blockedItem(undefined, why)).blocked)).toBe("team");
    expect(
      connections.neededScope({
        reason: "gate_failed",
        ownerId: "",
        detail: "for user:x",
      } as BlockedInfo),
    ).toBeUndefined();
  });

  it("the run summary and the live event carry it too", () => {
    const d = backend().detail("r_a20", OWNER);
    if (!d) throw new Error("no r_a20");
    const own = { ...d.run, blocked: { ...d.run.blocked, connectionScope: "own" } } as never;
    expect(toRunSummary(own).blocked?.connectionScope).toBe("own");
    expect(toRunDetail(d).blocked?.connectionScope).toBe("team");
    const block = d.events.findLast(
      (e) => e.type === "run.status_changed" && e.payload.to === "blocked",
    );
    if (!block) throw new Error("no block");
    expect(toRunEvent(block)).toMatchObject({ blocked: { connectionScope: "team" } });
  });

  /** The run's Connect link inside a memory router, rendered on the server: its href. */
  async function runLink(blocked: Partial<BlockedInfo>) {
    const run = toRunDetail(backend().detail("r_a20", OWNER) as never);
    run.blocked = { ...(run.blocked as BlockedInfo), ...blocked };
    const Here = (ConnectHereModule as Record<string, unknown>).ConnectHere;
    if (typeof Here !== "function") throw new Error("no ConnectHere");
    const root = createRootRoute({
      component: () =>
        createElement(Here as (p: Record<string, unknown>) => ReactNode, {
          server: run.blocked?.connection,
          scope: connections.neededScope(run.blocked),
        }),
    });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const markup = renderToString(createElement(RouterProvider, { router } as never));
    const anchor = /<a[^>]*data-connect-here[^>]*>/.exec(markup)?.[0] ?? "";
    const href = /href="([^"]*)"/.exec(anchor)?.[1];
    return { href: href?.replace(/&amp;/g, "&"), markup };
  }

  it("the run's link to Connect carries whose grant it needs", async () => {
    const t = await runLink({ connectionScope: "team" });
    expect(t.href).toBe("/connections?connect=sentry&scope=team");
    expect(t.markup).toContain("the team&#x27;s connection");
    const o = await runLink({ connectionScope: "own" });
    expect(o.href).toBe("/connections?connect=sentry&scope=own");
    expect(o.markup).toContain("its requester&#x27;s own connection");
  });

  it("starts the flow on the run's need; with none, an admin picks before any sign-in", () => {
    const list = listOf();
    const picked = flowWith(team("u_avery"), { server: "sentry", connections: list });
    expect(picked).toContain("data-scope-choice");
    expect(picked).toContain('data-connect-scope="unchosen"');
    expect(picked).not.toContain("data-connect-start");
    const forTeam = flowWith(team("u_avery"), {
      server: "sentry",
      scope: "team",
      connections: list,
    });
    expect(forTeam).toContain('data-connect-scope="team"');
    expect(forTeam).not.toContain("data-scope-choice");
    const forOwn = flowWith(team("u_avery"), { server: "linear", scope: "own", connections: list });
    expect(forOwn).toContain('data-connect-scope="own"');
  });

  it("says plainly when 'for me' won't unblock a run that uses the team's grant", () => {
    // A requester on a team-grant server: no run, and with one
    const bare = flowWith(team("u_marco"), { server: "sentry", connections: listOf() });
    expect(bare).toContain("doesn&#x27;t unblock a run");
    const needsTeam = flowWith(team("u_marco"), {
      server: "sentry",
      scope: "team",
      connections: listOf(),
    });
    expect(needsTeam).toContain("data-team-needed");
    expect(needsTeam).toContain("this run won&#x27;t use it");
    // A requester-grant server: their own connection is what their runs use
    const theirs = flowWith(team("u_marco"), { server: "linear", connections: listOf() });
    expect(theirs).toContain("Runs you ask for use your own grant");
    // Someone else's run that needs its requester's own grant
    const notMine = flowWith(team("u_avery"), {
      server: "linear",
      scope: "own",
      requesterId: "u_marco",
      connections: listOf(),
    });
    expect(notMine).toContain("Only they can make it");
  });

  it("the notes and the result, case by case", () => {
    const note = (c: Partial<connections.ConnectContext>) =>
      connections.connectNote({ server: "sentry", scope: "own", ...c });
    expect(note({ grant: "team" })).toContain("doesn't unblock a run");
    expect(note({ need: "team" })).toContain("won't unblock it");
    expect(note({ scope: "team", need: "own" })).toContain("won't unblock it");
    expect(note({ scope: "team", grant: "requester" })).toContain("requester's own");
    expect(note({ need: "own" })).toContain("if the run is yours");
    const done = (c: Partial<connections.ConnectContext>) =>
      connections.connectedText({ server: "sentry", scope: "own", ...c });
    expect(done({ need: "team" })).toContain("so it stays blocked");
    expect(done({ need: "own", isRequester: false })).toContain("so it stays blocked");
    expect(done({ need: "own", isRequester: true })).toContain("continues");
    expect(done({ scope: "team", need: "team" })).toContain("continues");
    expect(done({})).toBe("sentry is connected for you.");
  });

  it("the Connections screen says whose grant runs use on each server", () => {
    const rows = connections.serverRows(listOf());
    expect(rows.map((r) => [r.name, r.grant])).toEqual([
      ["linear", "requester"],
      ["sentry", "team"],
    ]);
    expect(connections.serverGrant(listOf(), "linear")).toBe("requester");
    expect(connections.serverGrant(listOf(), "sentry")).toBe("team");
    expect(connections.serverGrant(listOf(), "nope")).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ H3 */

describe("R3c H3: a stale context write is retried only over a revision the person saw", () => {
  const maintainer = meOf("u_jun", ["maintainer"]);

  it("a delayed reload after a real 409 holds the write; then exactly the shown digest", async () => {
    const s = state(maintainer);
    const { c } = client(s);
    const read = await c.getContextRecord("ctx_merge_queue");
    if (!read.ok) throw new Error(read.error);
    const opened = read.value.record.digest;
    s.team?.context?.simulateEdit("ctx_merge_queue", "user:u_avery");
    const first = await c.changeContextRecord("ctx_merge_queue", {
      kind: "revise",
      expect: context.writeGate(opened, undefined, read.value.record).ok ? opened : "",
      content: { ...read.value.record.content, title: "Mine" },
    });
    if (first.ok || !first.stale) throw new Error("expected a stale write");
    const stale = { sent: opened, current: first.stale.current };

    // The reload hasn't landed: the screen still shows the revision the write failed on
    const waiting = context.writeGate(opened, stale, read.value.record);
    expect(waiting).toEqual({ ok: false, why: "loading" });
    // In particular, never the 409's digest while the old revision is on screen
    expect(waiting.ok && waiting.expect).not.toBe(first.stale.current);

    // It lands, and the screen shows it: the write names exactly that revision
    const now = await c.getContextRecord("ctx_merge_queue");
    if (!now.ok) throw new Error(now.error);
    const ready = context.writeGate(opened, stale, now.value.record);
    expect(ready).toEqual({ ok: true, expect: now.value.record.digest });
    if (!ready.ok) return;
    const second = await c.changeContextRecord("ctx_merge_queue", {
      kind: "revise",
      expect: ready.expect,
      content: { ...now.value.record.content, title: "Mine" },
    });
    expect(second.ok).toBe(true);
  });

  it("a failed reload holds the write and says why; a later load frees it", async () => {
    const s = state(maintainer);
    const { c } = client(s);
    const read = await c.getContextRecord("ctx_merge_queue");
    if (!read.ok) throw new Error(read.error);
    const opened = read.value.record.digest;
    s.team?.context?.simulateEdit("ctx_merge_queue", "user:u_avery");
    const w = await c.changeContextRecord("ctx_merge_queue", {
      kind: "retire",
      expect: opened,
    });
    if (w.ok || !w.stale) throw new Error("expected a stale write");
    const stale = { sent: opened, current: w.stale.current };
    // The reload fails: the old record stays on screen, with the error
    expect(context.writeGate(opened, stale, read.value.record, "HTTP 502")).toEqual({
      ok: false,
      why: "load_failed",
      error: "HTTP 502",
    });
    // Nothing on screen at all is no better
    expect(context.writeGate(opened, stale, undefined)).toEqual({ ok: false, why: "loading" });
    // Loaded again: the write names the revision now shown, whatever the 409 said
    const later = { digest: `sha256:${"c".repeat(64)}` };
    expect(context.writeGate(opened, stale, later)).toEqual({ ok: true, expect: later.digest });
    // Before any conflict: the digest the person opened the form on, even if the screen moved
    expect(context.writeGate(opened, undefined, later)).toEqual({ ok: true, expect: opened });
  });

  it("shows every field the write replaces, and the form holds the save", async () => {
    const s = state(maintainer);
    const { c } = client(s);
    const read = await c.getContextRecord("ctx_merge_queue");
    if (!read.ok) throw new Error(read.error);
    const record = {
      ...read.value.record,
      content: {
        ...read.value.record.content,
        title: "Merge queue, revised",
        tags: ["ci", "merge"],
        scope: { level: "repository" as const, repository: "acme/web" },
        body: "Everything goes through the queue.",
      },
    };
    const Current = (CurrentRevisionModule as Record<string, unknown>).CurrentRevision;
    if (typeof Current !== "function") throw new Error("no CurrentRevision");
    const m = html(
      createElement(Current as (p: Record<string, unknown>) => ReactNode, {
        record,
        kind: "revise",
        names: new Map(),
      }),
    );
    expect(m).toContain(`data-current-digest="${record.digest}"`);
    for (const field of ["title", "scope", "tags", "body"])
      expect(m).toContain(`data-current-field="${field}"`);
    expect(m).toContain("Merge queue, revised");
    expect(m).toContain("acme/web");
    expect(m).toContain("#ci #merge");
    expect(m).toContain("Everything goes through the queue.");

    const form = (held: boolean) =>
      html(
        createElement(RecordForm, {
          title: "Revise",
          initial: context.draftOf(record.kind, record.content),
          submitLabel: held ? "Waiting for the current revision" : "Save over revision 3",
          submitDisabled: held,
          onSubmit: async () => ({ ok: false, error: "never" }),
          onClose: () => {},
        } as never),
      );
    const saveButton = (m2: string) => /<button[^>]*data-record-save[^>]*>/.exec(m2)?.[0] ?? "";
    expect(saveButton(form(true))).toContain("disabled");
    expect(saveButton(form(false))).not.toContain("disabled");
  });
});

/* ------------------------------------------------------------------ M1 */

describe("R3c M1: Home Screen installation metadata, same origin", () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

  it("links a standalone manifest and declares the Apple web app", () => {
    const index = read("../index.html");
    expect(index).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(index).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(index).toContain('<meta name="apple-mobile-web-app-title" content="Factory" />');
    const manifest = JSON.parse(read("../public/manifest.webmanifest")) as {
      display: string;
      start_url: string;
      scope: string;
      icons: { src: string }[];
    };
    expect(manifest).toMatchObject({ display: "standalone", start_url: "/", scope: "/" });
    // Same origin: every path is the app's own, and the icons ship with it
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith("/") && !icon.src.startsWith("//")).toBe(true);
      expect(read(`../public${icon.src}`).length).toBeGreaterThan(0);
    }
  });
});

/* ------------------------------------------------------------------ M3 */

type Unsub = "ok" | "reject" | "false";

function fakeBrowser(unsub: Unsub = "ok") {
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
        if (unsub === "reject") throw new Error("push service unreachable");
        if (unsub === "false") return false;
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
        perm = "granted";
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
  };
  return {
    env,
    calls,
    storage,
    subscription: () => sub,
    unsubscribeWorks: () => {
      unsub = "ok";
    },
  };
}

describe("R3c M3: push is off only once it is", () => {
  for (const how of ["reject", "false"] as const) {
    it(`an unsubscribe that ${how === "reject" ? "throws" : "answers false"} is not off, and can be retried`, async () => {
      const b = fakeBrowser(how);
      const s = state(REQUESTER);
      const { c, server } = client(s);
      const on = await push.turnOnPush(b.env, c);
      expect(on.ok).toBe(true);
      const off = await push.turnOffPush(b.env, c);
      expect(off.ok).toBe(false);
      expect(off.ok === false && off.error).toContain("still subscribed");
      expect(b.subscription()).not.toBeNull();
      expect((await push.pushState(b.env)).on).toBe(true);
      // The kept id stays, so the retry can finish the job
      expect(b.storage.has(push.STORAGE_KEY)).toBe(true);
      b.unsubscribeWorks();
      expect(await push.turnOffPush(b.env, c)).toEqual({ ok: true, value: { on: false } });
      expect(b.subscription()).toBeNull();
      expect(server.pushes.size).toBe(0);
      expect(b.storage.has(push.STORAGE_KEY)).toBe(false);
    });
  }

  it("without a kept id, turning off still removes the factory's registration", async () => {
    const b = fakeBrowser();
    const { c, server } = client(state(REQUESTER));
    await push.turnOnPush(b.env, c);
    expect(server.pushes.size).toBe(1);
    b.storage.clear();
    expect(await push.turnOffPush(b.env, c)).toEqual({ ok: true, value: { on: false } });
    expect(server.pushes.size).toBe(0);
    expect(b.subscription()).toBeNull();
  });

  it("on load, a registration the factory removed is registered again", async () => {
    const b = fakeBrowser();
    const { c, server } = client(state(REQUESTER));
    const on = await push.turnOnPush(b.env, c);
    if (!on.ok || !on.value.on) throw new Error("not on");
    server.pushes.clear();
    const now = await push.reconcilePush(b.env, c);
    expect(now.on).toBe(true);
    expect(server.pushes.size).toBe(1);
    const kept = JSON.parse(b.storage.get(push.STORAGE_KEY) ?? "{}") as { id?: string };
    expect(now.on && now.registrationId).toBe(kept.id);
    expect([...server.pushes.keys()]).toContain(kept.id);
  });

  it("on load, a subscription made with an older key shows as off", async () => {
    const b = fakeBrowser();
    const s = state(REQUESTER);
    const { c } = client(s);
    await push.turnOnPush(b.env, c);
    if (s.team) s.team.pushKey = "BBBB";
    expect(await push.reconcilePush(b.env, c)).toEqual({ on: false, note: push.KEY_CHANGED });
  });

  it("on load, no subscription is off, and a registration kept for it is removed", async () => {
    const b = fakeBrowser();
    const { c, server } = client(state(REQUESTER));
    await push.turnOnPush(b.env, c);
    await b.subscription()?.unsubscribe();
    expect(server.pushes.size).toBe(1);
    expect(await push.reconcilePush(b.env, c)).toEqual({ on: false });
    expect(server.pushes.size).toBe(0);
    expect(b.storage.has(push.STORAGE_KEY)).toBe(false);
  });
});

/* ------------------------------------------------------------------ L1 */

describe("R3c L1: the service worker checks where a click goes after parsing", () => {
  const source = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
  const ORIGIN = "https://factory.example.test";
  const load = (tabs: { url: string }[] = []) => {
    const listeners = new Map<string, (e: unknown) => void>();
    const opened: string[] = [];
    const navigated: string[] = [];
    const self = {
      location: { origin: ORIGIN },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => {},
      registration: { showNotification: async () => {} },
      clients: {
        claim: async () => {},
        matchAll: async () =>
          tabs.map((t) => ({
            url: t.url,
            focus: async () => ({
              navigate: async (u: string) => {
                navigated.push(u);
              },
            }),
          })),
        openWindow: async (url: string) => {
          opened.push(url);
        },
      },
    };
    new Function("self", source)(self);
    const click = async (path: unknown) => {
      let wait: Promise<unknown> = Promise.resolve();
      listeners.get("notificationclick")?.({
        notification: { close: () => {}, data: { path } },
        waitUntil: (p: Promise<unknown>) => (wait = p),
      });
      await wait;
    };
    return { click, opened, navigated };
  };

  it("opens the exact run or the Inbox on this origin, and nothing else", async () => {
    const cases: [unknown, string][] = [
      ["/runs/r_a20", `${ORIGIN}/runs/r_a20`],
      ["/", `${ORIGIN}/`],
      // Starts with one slash, but parses to another origin
      ["/\\evil.example.test/", `${ORIGIN}/`],
      ["/\\/evil.example.test/runs/r_1", `${ORIGIN}/`],
      // Normalises out of the run route
      ["/runs/../settings", `${ORIGIN}/`],
      ["/runs/r_a20/../../connections", `${ORIGIN}/`],
      // Not exactly a route: a query, a fragment, a sub-path, another screen, a bad run id
      ["/runs/r_a20?next=https://evil.example.test", `${ORIGIN}/`],
      ["/runs/r_a20#x", `${ORIGIN}/`],
      ["/runs/r_a20/plan", `${ORIGIN}/`],
      ["/context/ctx_x", `${ORIGIN}/`],
      ["/runs/<script>", `${ORIGIN}/`],
      // Older notifications' data, or none
      ["https://evil.example.test/runs/r_1", `${ORIGIN}/`],
      [`${ORIGIN}/runs/r_a20`, `${ORIGIN}/runs/r_a20`],
      [42, `${ORIGIN}/`],
      [undefined, `${ORIGIN}/`],
    ];
    for (const [path, want] of cases) {
      const sw = load();
      await sw.click(path);
      expect([String(path), sw.opened]).toEqual([String(path), [want]]);
    }
  });

  it("navigates an open tab of this app to the checked route only", async () => {
    const sw = load([{ url: "https://other.example.test/" }, { url: `${ORIGIN}/runs` }]);
    await sw.click("/\\evil.example.test/");
    expect(sw.navigated).toEqual([`${ORIGIN}/`]);
    expect(sw.opened).toEqual([]);
  });
});
