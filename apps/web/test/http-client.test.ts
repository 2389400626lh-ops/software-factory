import type { FactoryEvent, MeResponse } from "@agentrail/contracts";
import { API_ROUTES } from "@agentrail/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { NOT_AVAILABLE } from "../src/data/client.ts";
import { connectHttpClient, createHttpClient, ROUTES } from "../src/data/http-client.ts";
import { selectClient } from "../src/data/select.ts";
import type { Backoff } from "../src/data/sse.ts";
import type { RunEvent } from "../src/model/events.ts";
import {
  exampleDetail,
  exampleEvents,
  exampleInbox,
  exampleLedger,
  exampleRuns,
  VERIFY_ID,
  verifyDetail,
  verifyRun,
} from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch, manualTimers } from "./fake-server.ts";

const ME: MeResponse = { kind: "user", id: "alice", displayName: "Alice Chen" };
const BACKOFF: Backoff = { initialMs: 100, maxMs: 1600, random: () => 0.5 };

function state(): FakeState {
  const detail = exampleDetail();
  return {
    health: { ok: true, version: "0.1.0-test", mode: "local" },
    me: ME,
    runs: [verifyRun, ...exampleRuns],
    details: new Map([
      [VERIFY_ID, verifyDetail],
      [detail.run.id, detail],
    ]),
    inbox: exampleInbox,
    ledger: exampleLedger,
    events: exampleEvents,
  };
}

const runEvent = (e: FactoryEvent, seq: number, node = "coord-a"): FactoryEvent =>
  ({ ...e, id: `${node}:${seq}`, node, seq }) as FactoryEvent;

const statusEvent = exampleEvents.find((e) => e.type === "run.status_changed") as FactoryEvent;

function client(s = state()) {
  const server = fakeFetch(s);
  const clock = manualTimers();
  const c = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me: s.me,
    timers: clock.timers,
    backoff: BACKOFF,
  });
  return { c, server, clock };
}

beforeEach(() => FakeEventSource.reset());

describe("routes", () => {
  it("are exactly the contract's API_ROUTES", () => {
    expect(ROUTES).toEqual(API_ROUTES);
  });

  it("every API v0 route is used by some client call", async () => {
    const s = state();
    const server = fakeFetch(s);
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    const c = r.client;
    await c.listRuns();
    await c.getRun(VERIFY_ID);
    await c.listInbox();
    await c.listLedger();
    await c.act(VERIFY_ID, { kind: "rerun_gate" });
    const off1 = c.subscribe(() => {});
    const off2 = c.subscribeRun(VERIFY_ID, () => {});
    const used = new Set(server.hits.map((h) => h.route));
    for (const es of FakeEventSource.instances) {
      const path = new URL(es.url, "http://x").pathname;
      if (path === API_ROUTES.events) used.add("events");
      if (path === API_ROUTES.runEvents.replace(":id", VERIFY_ID)) used.add("runEvents");
    }
    // Milestone 1b routes the client doesn't call yet. P1-25 adds the calls and empties this list.
    const notYetCalled = new Set(["workItems", "estimate", "workflows", "blob"]);
    expect([...used].sort()).toEqual(
      Object.keys(API_ROUTES)
        .filter((route) => !notYetCalled.has(route))
        .sort(),
    );
    off1();
    off2();
  });
});

describe("connecting", () => {
  it("asks /health and /me and reports the server version", async () => {
    const server = fakeFetch(state());
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.health.version).toBe("0.1.0-test");
    expect(r.client.source).toBe("api");
    expect(r.client.me()).toMatchObject({ id: "alice", name: "Alice Chen", kind: "user" });
    expect(server.hits.map((h) => h.path)).toEqual([API_ROUTES.health, API_ROUTES.me]);
  });

  it("fails without throwing when the server errors", async () => {
    const server = fakeFetch(state(), { fail: 503 });
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r).toEqual({ ok: false, error: "server unavailable" });
  });

  it("gives up on a server that never answers", async () => {
    const server = fakeFetch(state(), { hang: true });
    const clock = manualTimers();
    const pending = connectHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      timers: clock.timers,
      timeoutMs: 1000,
    });
    clock.advance(1000);
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/No answer from \/api\/v0\/health in 1000 ms/);
  });

  it("refuses a body that isn't API v0's health", async () => {
    const s = state();
    const server = fakeFetch({ ...s, health: { hello: "world" } as never });
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok).toBe(false);
  });
});

describe("client selection", () => {
  it("uses fixtures when ?data=fixtures is set, without asking the server", async () => {
    const server = fakeFetch(state());
    const r = await selectClient({
      search: "?data=fixtures",
      fetch: server.fetch,
      EventSource: FakeEventSource,
    });
    expect(r.source).toBe("fixtures");
    expect(server.hits).toEqual([]);
  });

  it("uses the API when /health answers", async () => {
    const server = fakeFetch(state());
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.source).toBe("api");
    if (r.source === "api") expect(r.version).toBe("0.1.0-test");
  });

  it("falls back to fixtures, with the reason, when nothing answers", async () => {
    const server = fakeFetch(state(), { fail: 502 });
    const r = await selectClient({
      search: "?tab=gates",
      fetch: server.fetch,
      EventSource: FakeEventSource,
    });
    expect(r).toEqual({
      source: "fixtures",
      reason: "no factory server answered: server unavailable",
    });
  });

  it("falls back when fetch itself throws (connection refused)", async () => {
    const r = await selectClient({
      search: "",
      fetch: () => Promise.reject(new TypeError("Failed to fetch")),
      EventSource: FakeEventSource,
    });
    expect(r).toEqual({
      source: "fixtures",
      reason: "no factory server answered: Failed to fetch",
    });
  });
});

describe("reads", () => {
  it("lists runs as UI summaries, newest first as the server sent them", async () => {
    const { c } = client();
    const runs = await c.listRuns();
    expect(runs.map((r) => r.id)).toEqual([VERIFY_ID, "r_8f2c", "r_c5v9"]);
    expect(runs[0]).toMatchObject({ verifyOnly: true, state: "succeeded" });
    expect(runs[1]).toMatchObject({ risk: "low", autonomy: "shadow", requesterId: "bob" });
  });

  it("learns people from what the server names", async () => {
    const { c } = client();
    expect((await c.listPeople()).map((p) => p.id)).toEqual(["alice"]);
    await c.listRuns();
    const ids = (await c.listPeople()).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(["alice", "bob", "carol", "acme-factory-bot"]));
    const bot = (await c.listPeople()).find((p) => p.id === "acme-factory-bot");
    expect(bot?.kind).toBe("agent");
  });

  it("gets a run's detail, and null for an unknown run (404)", async () => {
    const { c } = client();
    const run = await c.getRun(VERIFY_ID);
    expect(run?.verifyOnly).toBe(true);
    expect(run?.evidence.map((e) => e.gate)).toEqual(["required_checks", "tests", "ai_review"]);
    expect(await c.getRun("r_nope")).toBeNull();
  });

  it("throws a readable error for other failures, so screens can show it", async () => {
    const s = state();
    const server = fakeFetch(s, { fail: 500 });
    const c = createHttpClient({ fetch: server.fetch, EventSource: FakeEventSource, me: ME });
    await expect(c.listRuns()).rejects.toThrow("server unavailable");
    await expect(c.getRun(VERIFY_ID)).rejects.toThrow("server unavailable");
  });

  it("maps the Inbox's gate asks into their own sections", async () => {
    const { c } = client();
    const items = await c.listInbox();
    const sections = new Set(items.map((i) => i.section));
    expect(sections).toEqual(
      new Set(["approvals", "stale", "questions", "blocked", "overrides", "inconclusive"]),
    );
    expect(items.find((i) => i.section === "inconclusive")?.gate).toBeDefined();
  });
});

describe("actions", () => {
  it("re-runs a gate with POST runs/:id/actions", async () => {
    const { c, server } = client();
    expect(await c.act(VERIFY_ID, { kind: "rerun_gate", gate: "tests" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(server.actions).toEqual([
      { runId: VERIFY_ID, body: { kind: "rerun_gate", gate: "tests" } },
    ]);
    const hit = server.hits.at(-1);
    expect(hit?.method).toBe("POST");
  });

  it("reports the server's error text", async () => {
    const { c } = client();
    expect(await c.act("r_nope", { kind: "rerun_gate" })).toEqual({
      ok: false,
      error: "no run r_nope",
    });
  });

  it("answers 'not available yet' for everything API v0 doesn't have, without a request", async () => {
    const { c, server } = client();
    const before = server.hits.length;
    expect(await c.decide({ runId: VERIFY_ID, decision: "approve", artifactHash: "x" })).toEqual({
      ok: false,
      error: NOT_AVAILABLE,
    });
    expect(await c.bulkApprove([])).toEqual({ ok: false, error: NOT_AVAILABLE });
    for (const action of [
      { kind: "cancel" },
      { kind: "retry" },
      { kind: "pause" },
      { kind: "waive", gate: "tests", reason: "because I said so" },
    ] as const)
      expect(await c.act(VERIFY_ID, action)).toEqual({ ok: false, error: NOT_AVAILABLE });
    expect(server.hits.length).toBe(before);
    expect(c.capabilities).toMatchObject({
      decide: false,
      bulkApprove: false,
      ledger: true,
      catalog: false,
    });
    expect([...c.capabilities.actions]).toEqual(["rerun_gate"]);
  });
});

describe("ledger", () => {
  it("reads GET ledger as the contract's LedgerEntry list, unchanged", async () => {
    const { c, server } = client();
    const entries = await c.listLedger();
    expect(entries).toEqual(exampleLedger);
    expect(server.hits.at(-1)).toMatchObject({ method: "GET", path: API_ROUTES.ledger });
  });

  it("fails loudly on a body that isn't a ledger", async () => {
    const s = state();
    s.ledger = [{ id: "le_x" }] as never;
    const { c } = client(s);
    await expect(c.listLedger()).rejects.toThrow(/Unexpected response/);
  });
});

describe("event streams", () => {
  it("delivers mapped events and shares one stream among subscribers", () => {
    const { c } = client();
    const a: RunEvent[] = [];
    const b: RunEvent[] = [];
    const offA = c.subscribe((e) => a.push(e));
    const offB = c.subscribe((e) => b.push(e));
    expect(FakeEventSource.instances.length).toBe(1);
    const es = FakeEventSource.latest();
    expect(new URL(es.url, "http://x").pathname).toBe(API_ROUTES.events);
    es.open();
    es.send(statusEvent);
    expect(a.map((e) => e.type)).toEqual(["run.state_changed"]);
    expect(b).toEqual(a);
    offA();
    expect(es.closed).toBe(false);
    offB();
    expect(es.closed).toBe(true);
  });

  it("follows one run on its own route", () => {
    const { c } = client();
    const got: RunEvent[] = [];
    const off = c.subscribeRun(VERIFY_ID, (e) => got.push(e));
    const es = FakeEventSource.latest();
    expect(es.url).toBe(`/api/v0/runs/${VERIFY_ID}/events`);
    es.open();
    for (const e of verifyDetail.events) es.send(e);
    expect(got.map((e) => e.type)).toEqual([
      "timeline.appended",
      "gate.result",
      "timeline.appended",
      "run.state_changed",
    ]);
    off();
  });

  it("ignores frames that aren't catalog events", () => {
    const { c } = client();
    const got: RunEvent[] = [];
    c.subscribe((e) => got.push(e));
    const es = FakeEventSource.latest();
    es.open();
    es.onmessage?.({ data: "not json", lastEventId: "coord-a:900" });
    es.onmessage?.({ data: JSON.stringify({ hello: 1 }), lastEventId: "coord-a:901" });
    expect(got).toEqual([]);
  });

  it("lets the browser retry by itself, then takes over with backoff when it gives up", () => {
    const { c, clock } = client();
    const states: string[] = [];
    c.subscribeConnection((s) => states.push(s));
    c.subscribe(() => {});
    const first = FakeEventSource.latest();
    first.open();
    expect(c.connection()).toBe("live");
    first.dropAndRetry();
    // The browser reconnects on its own and sends Last-Event-ID itself: no new EventSource
    expect(FakeEventSource.instances.length).toBe(1);
    expect(c.connection()).toBe("reconnecting");
    first.dropForGood();
    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances.length).toBe(1);
    expect(clock.pendingDelays()).toEqual([200]); // second failure: 100 · 2¹
    clock.advance(200);
    expect(FakeEventSource.instances.length).toBe(2);
    FakeEventSource.latest().open();
    expect(c.connection()).toBe("live");
    expect(states).toEqual(["connecting", "live", "reconnecting", "live"]);
  });

  it("backs off exponentially up to the cap and reads offline after repeated failures", () => {
    const { c, clock } = client();
    c.subscribe(() => {});
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      FakeEventSource.latest().dropForGood();
      delays.push(...clock.pendingDelays());
      clock.advance(clock.pendingDelays()[0] ?? 0);
    }
    expect(delays).toEqual([100, 200, 400, 800, 1600, 1600, 1600]);
    expect(c.connection()).toBe("offline");
    FakeEventSource.latest().open();
    expect(c.connection()).toBe("live");
  });

  it("resumes after the last event it saw and never delivers an event twice", () => {
    const { c, clock } = client();
    const got: string[] = [];
    c.subscribe((e) => {
      if (e.type !== "stream.resynced") got.push(`${e.type}@${e.at}`);
    });
    const ids: string[] = [];
    c.subscribe(() => {});
    const es1 = FakeEventSource.latest();
    es1.open();
    const e1 = runEvent(statusEvent, 10);
    const e2 = runEvent(statusEvent, 11);
    const e3 = runEvent(statusEvent, 12);
    es1.send(e1);
    es1.send(e2);
    ids.push(e1.id, e2.id);
    es1.dropForGood();
    clock.advance(100);
    const es2 = FakeEventSource.latest();
    expect(es2).not.toBe(es1);
    // A new EventSource can't set the Last-Event-ID header, so the position rides in the URL
    expect(es2.lastEventIdParam).toBe("coord-a:11");
    es2.open();
    // A server that ignores the position replays from the start: the replays are dropped
    es2.send(e1);
    es2.send(e2);
    es2.send(e3);
    expect(got.length).toBe(3);
  });

  it("drops a replay delivered through the browser's own reconnect too", () => {
    const { c } = client();
    const seen: RunEvent[] = [];
    c.subscribe((e) => seen.push(e));
    const es = FakeEventSource.latest();
    es.open();
    es.send(runEvent(statusEvent, 5));
    es.dropAndRetry();
    es.open();
    es.send(runEvent(statusEvent, 5));
    es.send(runEvent(statusEvent, 6));
    expect(seen.filter((e) => e.type === "run.state_changed").length).toBe(2);
  });

  it("tracks each node's sequence on its own", () => {
    const { c } = client();
    const seen: RunEvent[] = [];
    c.subscribe((e) => seen.push(e));
    const es = FakeEventSource.latest();
    es.open();
    es.send(runEvent(statusEvent, 7, "laptop"));
    es.send(runEvent(statusEvent, 3, "peer-b"));
    es.send(runEvent(statusEvent, 7, "laptop"));
    expect(seen.length).toBe(2);
  });

  it("tells subscribers to refetch after a reconnect, since events may have been missed", () => {
    const { c, clock } = client();
    const seen: RunEvent["type"][] = [];
    c.subscribeRun(VERIFY_ID, (e) => seen.push(e.type));
    FakeEventSource.latest().open();
    expect(seen).toEqual([]);
    FakeEventSource.latest().dropForGood();
    clock.advance(100);
    FakeEventSource.latest().open();
    expect(seen).toEqual(["stream.resynced"]);
  });

  it("stops reconnecting once nobody listens", () => {
    const { c, clock } = client();
    const off = c.subscribe(() => {});
    FakeEventSource.latest().dropForGood();
    off();
    clock.advance(10_000);
    expect(FakeEventSource.instances.length).toBe(1);
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("close() shuts every stream", () => {
    const { c } = client();
    c.subscribe(() => {});
    c.subscribeRun(VERIFY_ID, () => {});
    c.close();
    expect(FakeEventSource.instances.every((es) => es.closed)).toBe(true);
  });
});
