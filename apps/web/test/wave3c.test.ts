/**
 * Wave 3c (P2-F66), the web app:
 * - R3d M4: reconciling push on load tells a browser that answered "no subscription" apart from
 *   one that couldn't say (a lookup threw). The second keeps the factory's registration and asks
 *   again; only a confirmed absence removes it.
 * - The solo Inbox's `needs_connection` dialog (P2-F57's follow-up): in solo mode over the API it
 *   offers the Connections screen's flow, on the one grant this machine's runs use, as team mode
 *   does; the fixture demo and a factory with no MCP configured keep `factory connect`.
 */
import type { ConnectionsResponse, MeResponse, Role } from "@agentrail/contracts";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { ConnectDialog } from "../src/components/team/ConnectDialog.tsx";
import { type FactoryClient, NO_MCP } from "../src/data/client.ts";
import { createDemoConnections } from "../src/data/demo/connections.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { DEMO_VAPID_KEY } from "../src/data/fixture-team.ts";
import { AGENT_CAPABILITIES, createHttpClient } from "../src/data/http-client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { actionsOf } from "../src/model/access.ts";
import type { PushEnv, PushSub } from "../src/model/push.ts";
import * as push from "../src/model/push.ts";
import type { InboxItem } from "../src/model/types.ts";
import { NotificationsScreen } from "../src/screens/NotificationsScreen.tsx";
import { exampleEvents, exampleInbox, exampleLedger, exampleRuns } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const Provider = FactoryProvider as (p: {
  client: FactoryClient;
  children?: ReactNode;
}) => ReactNode;
const within = (client: unknown, el: ReactNode) =>
  renderToStaticMarkup(createElement(Provider, { client: client as FactoryClient }, el) as never);

const meOf = (id: string, roles: Role[]): MeResponse => ({
  kind: "user",
  id,
  displayName: id,
  mode: "team",
  roles,
  can: [...actionsOf(roles)],
  via: "tailnet",
});
const REQUESTER = meOf("u_marco", ["requester"]);
const ADMIN = meOf("u_avery", ["admin"]);
/** Solo mode: GET me names the owner, with no team mode and no roles. */
const OWNER: MeResponse = { kind: "user", id: "alice", displayName: "Alice" };

function teamState(me: MeResponse): FakeState {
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
    } as never,
  };
}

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

const httpClient = (s: FakeState) => {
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

beforeEach(() => FakeEventSource.reset());

/* ------------------------------------------------------------------ R3d M4 */

type Lookup = "getRegistration" | "getSubscription";

/**
 * A browser whose lookups can be made to throw: `failNext(lookup, n)` makes the next `n` calls of
 * that lookup reject, as a service worker still starting or a push manager failing once does.
 */
function flakyBrowser() {
  const storage = new Map<string, string>();
  const failures: Record<Lookup, number> = { getRegistration: 0, getSubscription: 0 };
  const calls: Record<Lookup, number> = { getRegistration: 0, getSubscription: 0 };
  const sleeps: number[] = [];
  let sub: PushSub | null = null;
  let n = 0;
  const fail = (lookup: Lookup) => {
    calls[lookup]++;
    if (failures[lookup] > 0) {
      failures[lookup]--;
      throw new DOMException("The operation failed for an unknown transient reason", "AbortError");
    }
  };
  const reg = {
    pushManager: {
      getSubscription: async () => {
        fail("getSubscription");
        return sub;
      },
      subscribe: async (o: { applicationServerKey: Uint8Array }) => {
        n++;
        const endpoint = `https://push.example.test/sub/${n}`;
        const s: PushSub = {
          endpoint,
          options: { applicationServerKey: o.applicationServerKey.slice().buffer },
          toJSON: () => ({ endpoint, keys: { p256dh: "p256dh-test", auth: "auth-test" } }),
          unsubscribe: async () => {
            if (sub === s) sub = null;
            return true;
          },
        };
        sub = s;
        return s;
      },
    },
  };
  let perm: "default" | "granted" | "denied" = "default";
  const env: PushEnv = {
    secure: true,
    origin: "https://factory.example.test",
    serviceWorker: {
      register: async () => reg,
      getRegistration: async () => {
        fail("getRegistration");
        return reg;
      },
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
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return {
    env,
    storage,
    calls,
    sleeps,
    failNext: (lookup: Lookup, times = 1) => {
      failures[lookup] = times;
      calls.getRegistration = 0;
      calls.getSubscription = 0;
    },
    subscription: () => sub,
  };
}

/**
 * A browser subscribed and registered with the factory. `unregistered` records every registration
 * the client asked the factory to remove: the bug was one such call on a lookup that threw.
 */
async function subscribed() {
  const b = flakyBrowser();
  const { c, server } = httpClient(teamState(REQUESTER));
  const unregistered: string[] = [];
  const client = {
    pushKey: () => c.pushKey(),
    registerPush: (r: Parameters<FactoryClient["registerPush"]>[0]) => c.registerPush(r),
    unregisterPush: (id: string) => {
      unregistered.push(id);
      return c.unregisterPush(id);
    },
  };
  const on = await push.turnOnPush(b.env, client);
  if (!on.ok || !on.value.on || !on.value.registrationId) throw new Error("not on");
  return { b, c: client, server, unregistered, endpoint: on.value.endpoint };
}

const kept = (b: ReturnType<typeof flakyBrowser>) =>
  JSON.parse(b.storage.get(push.STORAGE_KEY) ?? "{}") as { endpoint?: string; id?: string };

/** The factory's registrations, as endpoint by id. */
const registered = (server: { pushes: Map<string, { endpoint: string }> }) =>
  Object.fromEntries([...server.pushes].map(([id, p]) => [id, p.endpoint]));

describe("R3d M4: a transient browser error doesn't delete a working push registration", () => {
  for (const lookup of ["getRegistration", "getSubscription"] as const) {
    it(`${lookup} throwing once: asked again, the registration stays and the state is on`, async () => {
      const { b, c, server, unregistered, endpoint } = await subscribed();
      b.failNext(lookup, 1);
      const now = await push.reconcilePush(b.env, c);
      // Asked again after a pause, not given up on
      expect(b.calls[lookup]).toBe(2);
      expect(b.sleeps.length).toBe(1);
      // Nothing was removed: the factory holds one registration for this browser, the one kept
      expect(unregistered).toEqual([]);
      const id = kept(b).id ?? "";
      expect(registered(server)).toEqual({ [id]: endpoint });
      expect(now).toEqual({ on: true, endpoint, registrationId: id });
      expect(kept(b).endpoint).toBe(endpoint);
      expect(b.subscription()?.endpoint).toBe(endpoint);
    });

    it(`${lookup} throwing every time: unknown, nothing removed, and a later check is on`, async () => {
      const { b, c, server, unregistered, endpoint } = await subscribed();
      const before = kept(b);
      b.failNext(lookup, push.LOOKUP_TRIES);
      const unknown = await push.reconcilePush(b.env, c);
      expect(unknown).toEqual({ on: false, unknown: true, note: push.STATE_UNKNOWN });
      expect(b.calls[lookup]).toBe(push.LOOKUP_TRIES);
      expect(unregistered).toEqual([]);
      expect(registered(server)).toEqual({ [before.id ?? ""]: endpoint });
      expect(kept(b)).toEqual(before);
      // The browser answers again: a successful reconcile, still one registration for it
      const later = await push.reconcilePush(b.env, c);
      expect(unregistered).toEqual([]);
      const id = kept(b).id ?? "";
      expect(later).toEqual({ on: true, endpoint, registrationId: id });
      expect(registered(server)).toEqual({ [id]: endpoint });
    });
  }

  it("pushState says unknown, not off, while the browser can't say", async () => {
    const { b, endpoint } = await subscribed();
    const id = kept(b).id;
    b.failNext("getSubscription", push.LOOKUP_TRIES);
    expect(await push.pushState(b.env)).toEqual({
      on: false,
      unknown: true,
      note: push.STATE_UNKNOWN,
    });
    b.failNext("getRegistration", 1);
    expect(await push.pushState(b.env)).toEqual({ on: true, endpoint, registrationId: id });
  });

  it("a confirmed absence still removes the kept registration (control)", async () => {
    const { b, c, server, unregistered } = await subscribed();
    const id = kept(b).id;
    await b.subscription()?.unsubscribe();
    // A lookup failing first doesn't change a confirmed answer that follows
    b.failNext("getSubscription", 1);
    expect(await push.reconcilePush(b.env, c)).toEqual({ on: false });
    expect(unregistered).toEqual([id]);
    expect(server.pushes.size).toBe(0);
    expect(b.storage.has(push.STORAGE_KEY)).toBe(false);
  });

  it("the default pause between lookups is a real timer, short and bounded", async () => {
    const { b, c, unregistered } = await subscribed();
    const { sleep: _, ...env } = b.env;
    b.failNext("getRegistration", 1);
    const started = Date.now();
    expect(await push.reconcilePush(env, c)).toMatchObject({ on: true });
    expect(unregistered).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("the Notifications screen shows unknown with Check again, not off with Turn on", () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    f.setActingAs("u_marco");
    const env = flakyBrowser().env;
    const screen = (initial: push.PushState) =>
      within(f, createElement(NotificationsScreen, { env, initial }));
    const unknown = screen({ on: false, unknown: true, note: push.STATE_UNKNOWN });
    expect(unknown).toContain('data-push-state="unknown"');
    expect(unknown).toContain("data-push-recheck");
    expect(unknown).toContain("keeps this browser&#x27;s registration");
    expect(unknown).not.toContain("data-push-on");
    expect(unknown).not.toContain('data-push-state="off"');
    // Control: a confirmed off offers Turn on
    const off = screen({ on: false });
    expect(off).toContain('data-push-state="off"');
    expect(off).toContain("data-push-on");
    expect(off).not.toContain("data-push-recheck");
  });
});

/* ------------------------------------------------------------------ solo Inbox dialog */

const blockedItem = (scope?: "own" | "team"): InboxItem =>
  ({
    id: "blocked:r_conn",
    section: "blocked",
    runId: "r_conn",
    title: "Find why checkout p99 latency doubled",
    template: { name: "investigate", version: "1" },
    state: "blocked",
    stages: [],
    gates: { passed: 0, total: 0 },
    costUsd: 0,
    agentMinutes: 0,
    assigneeIds: ["alice"],
    blocked: {
      reason: "needs_connection",
      ownerId: "alice",
      detail: "Needs a connection to sentry",
      connection: "sentry",
      ...(scope ? { connectionScope: scope } : {}),
    },
  }) as unknown as InboxItem;

const dialog = (
  client: unknown,
  item: InboxItem,
  live?: { data?: ConnectionsResponse; error?: string },
) =>
  within(
    client,
    createElement(ConnectDialog, {
      item,
      onClose: () => {},
      onCheck: () => {},
      ...(live ? { live: { data: live.data, error: live.error, reload: () => {} } } : {}),
    }),
  );

const listed = async (c: FactoryClient): Promise<ConnectionsResponse> => {
  const r = await c.listConnections();
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

describe("the solo Inbox's needs_connection dialog offers the Connect flow", () => {
  it("solo over the API: the flow for the block's server, on the one grant, with no choice", async () => {
    const { c } = httpClient(soloState(true));
    const data = await listed(c);
    for (const scope of [undefined, "own", "team"] as const) {
      const m = dialog(c, blockedItem(scope), { data });
      expect(m).toContain('data-needs-connection="sentry"');
      expect(m).toContain('data-connect-server="sentry"');
      expect(m).toContain('data-connect-scope="team"');
      expect(m).toContain('data-connect-state="idle"');
      expect(m).toContain("data-connect-start=");
      expect(m).not.toContain("data-scope-choice");
      expect(m).not.toContain("data-team-needed");
      expect(m).toContain("data-check-connections");
      // The command stays, as the other way
      expect(m).toContain("factory connect sentry");
    }
  });

  it("solo over the API, the dialog loading its own list: still the flow", () => {
    const { c } = httpClient(soloState(true));
    const m = dialog(c, blockedItem());
    expect(m).toContain('data-connect-server="sentry"');
    expect(m).toContain('data-connect-scope="team"');
  });

  it("solo with no MCP configured (404): the command, and how to add the server", () => {
    const { c } = httpClient(soloState(false));
    const m = dialog(c, blockedItem(), { error: NO_MCP });
    expect(m).not.toContain("data-connect-state");
    expect(m).toContain("factory connect sentry");
    expect(m).toContain("data-no-mcp");
    expect(m).toContain("integrations.mcp");
  });

  it("the solo fixture demo keeps factory connect", () => {
    const f = createFixtureClient({ scheduler: manualScheduler() });
    const m = dialog(f, blockedItem());
    expect(m).not.toContain("data-connect-state");
    expect(m).toContain("factory connect sentry");
  });

  it("team mode is unchanged: an admin gets the flow on the run's scope", async () => {
    const { c } = httpClient(teamState(ADMIN));
    const data = await listed(c);
    const m = dialog(c, blockedItem("team"), { data });
    expect(m).toContain('data-connect-server="sentry"');
    expect(m).toContain('data-connect-scope="team"');
  });
});
