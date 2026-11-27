/**
 * P2-F39 (review P2-R2a M3): a browser a team factory refuses gets the refused page, with what to
 * do, at its very first request and after losing its session in an open app, on a coordinator and
 * on a copying replica. Never the demo data, and nothing read before stays on screen.
 */
import type { AccessError, HealthResponse, MeResponse } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { AccessRefused, RefusalGate } from "../src/components/team/AccessRefused.tsx";
import { demoDirectory, demoNodes, demoNodeView } from "../src/data/demo/team.ts";
import {
  connectHttpClient,
  type FetchLike,
  type HttpClient,
  refusalOf,
  stillCopying,
} from "../src/data/http-client.ts";
import { selectClient } from "../src/data/select.ts";
import type { Backoff } from "../src/data/sse.ts";
import { actionsOf } from "../src/model/access.ts";
import { exampleEvents, exampleInbox, exampleLedger, exampleRuns } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch, manualTimers } from "./fake-server.ts";
import { NOW } from "./helpers.ts";

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const BACKOFF: Backoff = { initialMs: 100, maxMs: 1600, random: () => 0.5 };

const ME: MeResponse = {
  kind: "user",
  id: "u_priya",
  displayName: "Priya Nair",
  mode: "team",
  roles: ["requester", "approver"],
  can: [...actionsOf(["requester", "approver"])],
  via: "owner_session",
};

const NO_SESSION: AccessError = { ok: false, error: "no session", code: "unauthenticated" };
const SYNCING: AccessError = {
  ok: false,
  error: "syncing",
  code: "replica_syncing",
  coordinator: { node: "coordinator-demo", url: "https://factory.example.test" },
};

/** Every route the fake serves: a refusal on all of them is a browser with no session at all. */
const ALL_ROUTES = [
  "health",
  "me",
  "runs",
  "run",
  "inbox",
  "ledger",
  "events",
  "runEvents",
  "runActions",
  "workItems",
  "workflows",
  "users",
  "nodes",
];

const health = (node: "coordinator" | "replica" | "copying"): HealthResponse => ({
  ok: true,
  version: "0.2.0-test",
  mode: "local",
  capabilities: ["agents", "verify"],
  node: demoNodeView(node, NOW),
});

const state = (node: "coordinator" | "replica" | "copying", over: Partial<FakeState> = {}) => ({
  health: health(node),
  me: ME,
  runs: exampleRuns,
  details: new Map(),
  inbox: exampleInbox,
  ledger: exampleLedger,
  events: exampleEvents,
  team: { directory: demoDirectory(false), nodes: demoNodes(NOW) },
  ...over,
});

/** A private string from the runs the server holds: it must never reach a refused page. */
const PRIVATE = exampleRuns[0]?.workItem.title ?? "";

beforeEach(() => FakeEventSource.reset());

describe("a cold start the server refuses (no session yet)", () => {
  it("a coordinator refusing GET health itself: the sign-in page, not the demo", async () => {
    const server = fakeFetch(
      state("coordinator", { refuse: { routes: ALL_ROUTES, status: 401, error: NO_SESSION } }),
    );
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.source).toBe("refused");
    if (r.source !== "refused") return;
    expect(r.access.code).toBe("unauthenticated");
    expect(r.health).toBeUndefined();
    // Nothing after the refused first request: no private route was even asked
    expect(server.hits.map((h) => h.route)).toEqual(["health"]);
    const markup = html(createElement(AccessRefused, { access: r.access, health: r.health }));
    expect(markup).toContain('data-refused="unauthenticated"');
    expect(markup).toContain("Sign in to this factory");
    expect(markup).toContain("factory login");
    expect(markup).not.toContain(PRIVATE);
  });

  it("a 401 that isn't an AccessError is still a refusal, never the demo", async () => {
    const fetch: FetchLike = async () => new Response("Unauthorized", { status: 401 });
    const r = await selectClient({ search: "", fetch, EventSource: FakeEventSource });
    expect(r).toMatchObject({ source: "refused", access: { code: "unauthenticated" } });
  });

  it("a copying replica refusing GET health: still copying, with the coordinator", async () => {
    const server = fakeFetch(
      state("copying", { refuse: { routes: ALL_ROUTES, status: 503, error: SYNCING } }),
    );
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r).toMatchObject({ source: "refused", access: { code: "replica_syncing" } });
    if (r.source !== "refused") return;
    const markup = html(createElement(AccessRefused, { access: r.access, health: r.health }));
    expect(markup).toContain("Still copying history from the coordinator");
    expect(markup).toContain('href="https://factory.example.test"');
    expect(markup).not.toContain(PRIVATE);
  });

  it("a copying replica answering health but refusing GET me: the same page, with its node", async () => {
    const server = fakeFetch(
      state("copying", {
        refuse: { routes: ["me", "runs", "inbox"], status: 503, error: SYNCING },
      }),
    );
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r).toMatchObject({ source: "refused", access: { code: "replica_syncing" } });
    if (r.source !== "refused") return;
    expect(r.health?.node?.baseline).toBe("copying");
    expect(server.hits.map((h) => h.route)).toEqual(["health", "me"]);
  });

  it("a server that is down, or a proxy with nothing behind it, still falls back to the demo", async () => {
    for (const status of [500, 502, 503, 504]) {
      const server = fakeFetch(state("coordinator"), { fail: status });
      const r = await selectClient({
        search: "",
        fetch: server.fetch,
        EventSource: FakeEventSource,
      });
      expect(r.source).toBe("fixtures");
    }
  });
});

describe("an open app that loses its session", () => {
  async function open(node: "coordinator" | "replica") {
    const s: FakeState = state(node);
    const server = fakeFetch(s);
    const clock = manualTimers();
    const r = await connectHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      timers: clock.timers,
      backoff: BACKOFF,
    });
    if (!r.ok) throw new Error(r.error);
    return { s, server, clock, client: r.client, health: r.health };
  }
  const gate = (client: HttpClient, h: HealthResponse) =>
    html(
      createElement(
        RefusalGate,
        { source: client, health: h },
        createElement("p", { "data-app": "shell" }, PRIVATE),
      ),
    );

  for (const node of ["coordinator", "replica"] as const)
    it(`on a ${node}: the next request swaps the app for the sign-in page`, async () => {
      const { s, client, health: h } = await open(node);
      expect(client.refusal()).toBeUndefined();
      expect((await client.listRuns()).length).toBeGreaterThan(0);
      expect(gate(client, h)).toContain('data-app="shell"');
      const seen: AccessError[] = [];
      client.subscribeRefusal((a) => seen.push(a));
      const feed = client.subscribe(() => {});
      const es = FakeEventSource.latest();

      s.refuse = { routes: ALL_ROUTES, status: 401, error: NO_SESSION };
      await expect(client.listRuns()).rejects.toThrow("You aren't signed in to this factory");

      expect(client.refusal()?.code).toBe("unauthenticated");
      expect(seen.map((a) => a.code)).toEqual(["unauthenticated"]);
      // The streams are closed: nothing keeps asking a server that refused us
      expect(es.closed).toBe(true);
      const markup = gate(client, h);
      expect(markup).toContain('data-refused="unauthenticated"');
      expect(markup).toContain("factory login");
      expect(markup).not.toContain('data-app="shell"');
      expect(markup).not.toContain(PRIVATE);
      // A second refusal changes nothing
      await expect(client.listInbox()).rejects.toThrow();
      expect(seen).toHaveLength(1);
      feed();
    });

  it("with nothing but its stream open: the stream's cursor refresh notices", async () => {
    const { s, clock, client } = await open("coordinator");
    await client.listRuns();
    const feed = client.subscribe(() => {});
    FakeEventSource.latest().open();
    s.refuse = { routes: ALL_ROUTES, status: 401, error: NO_SESSION };
    // The browser gives up on the stream (the server answers 401), twice, and the client asks the
    // snapshot route for a fresh cursor, which is refused
    for (let i = 0; i < 3 && !client.refusal(); i++) {
      FakeEventSource.latest().dropForGood();
      clock.advance(10_000);
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(client.refusal()?.code).toBe("unauthenticated");
    expect(FakeEventSource.latest().closed).toBe(true);
    const before = FakeEventSource.instances.length;
    clock.advance(60_000);
    expect(FakeEventSource.instances.length).toBe(before);
    feed();
  });

  it("a role refusing one request doesn't end access", async () => {
    const { s, client } = await open("coordinator");
    s.refuse = {
      routes: ["nodes"],
      status: 403,
      error: { ok: false, error: "role", code: "role_required", needs: ["maintainer"] },
    };
    expect((await client.listNodes()).ok).toBe(false);
    expect(client.refusal()).toBeUndefined();
  });

  it("a replica that stops serving (copying again) shows the copying page", async () => {
    const { s, client, health: h } = await open("replica");
    s.refuse = { routes: ALL_ROUTES, status: 503, error: SYNCING };
    await expect(client.listInbox()).rejects.toThrow();
    expect(client.refusal()?.code).toBe("replica_syncing");
    expect(gate(client, h)).toContain("Still copying history from the coordinator");
  });
});

describe("a copying replica's page reloads once its baseline is complete", () => {
  const answering =
    (status: number, body: unknown): FetchLike =>
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

  it("keeps waiting while health says copying, or refuses as replica_syncing", async () => {
    expect(await stillCopying(answering(200, health("copying")))).toBe(true);
    expect(await stillCopying(answering(503, SYNCING))).toBe(true);
  });

  it("reloads once complete, or once the refusal changed (now: no session)", async () => {
    expect(await stillCopying(answering(200, health("replica")))).toBe(false);
    expect(await stillCopying(answering(401, NO_SESSION))).toBe(false);
  });

  it("asks again later when nothing answered", async () => {
    expect(await stillCopying(answering(502, { ok: false, error: "bad gateway" }))).toBeUndefined();
    expect(
      await stillCopying(async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBeUndefined();
  });
});

describe("refusalOf", () => {
  it("is an AccessError on 401, 403 and 503, or any 401; nothing else", () => {
    expect(refusalOf(503, SYNCING)).toBe(SYNCING);
    expect(refusalOf(401, undefined)?.code).toBe("unauthenticated");
    expect(refusalOf(403, { ok: false, error: "origin not allowed" })).toBeUndefined();
    expect(refusalOf(503, { ok: false, error: "down" })).toBeUndefined();
    expect(refusalOf(500, NO_SESSION)).toBeUndefined();
  });
});
