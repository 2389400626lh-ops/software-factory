/**
 * Snapshot, then stream (api.ts): a subscription continues from the event head of the snapshot
 * read for it, instead of replaying the whole log (P1-R1a WEB-01).
 */
import type { MeResponse, RunsResponse } from "@agentrail/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { createHttpClient, EVENT_HEAD, earliestHead } from "../src/data/http-client.ts";
import { type Backoff, openEventStream } from "../src/data/sse.ts";
import { VERIFY_ID, verifyDetail } from "./contract-fixtures.ts";
import { FakeEventSource, manualTimers } from "./fake-server.ts";

const ME: MeResponse = { kind: "user", id: "owner" };
const BACKOFF: Backoff = { initialMs: 100, maxMs: 1600, random: () => 0.5 };
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

type Answer = { body: unknown; head?: string; status?: number };

/** fetch whose answers the test releases one by one, by path. */
function gatedFetch() {
  const waiting: { path: string; release: (a: Answer) => void }[] = [];
  const hits: string[] = [];
  const fetch = (input: string) => {
    const path = new URL(input, "http://127.0.0.1:7347").pathname;
    hits.push(path);
    return new Promise<Response>((resolve) => {
      waiting.push({
        path,
        release: (a) =>
          resolve(
            Response.json(a.body, {
              status: a.status ?? 200,
              headers: a.head === undefined ? {} : { [EVENT_HEAD]: a.head },
            }),
          ),
      });
    });
  };
  const answer = (path: string, a: Answer) => {
    const at = waiting.findIndex((w) => w.path === path);
    if (at < 0) throw new Error(`no request waiting for ${path}`);
    const [w] = waiting.splice(at, 1);
    w?.release(a);
  };
  return { fetch, answer, hits };
}

function client(fetch: (input: string) => Promise<Response>) {
  const clock = manualTimers();
  const c = createHttpClient({
    me: ME,
    EventSource: FakeEventSource,
    fetch,
    timers: clock.timers,
    backoff: BACKOFF,
  });
  return { c, clock };
}

beforeEach(() => FakeEventSource.reset());

describe("snapshot then stream", () => {
  it("a subscription made while its snapshot loads waits for it and continues from its head", async () => {
    const server = gatedFetch();
    const { c } = client(server.fetch);
    // A live hook starts its load, then subscribes, in that order and without waiting.
    const runs = c.listRuns();
    c.subscribe(() => {});
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(c.connection()).toBe("connecting");
    server.answer("/api/v0/runs", { body: [] satisfies RunsResponse, head: "local:40" });
    expect(await runs).toEqual([]);
    await flush();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:40");
    c.close();
  });

  it("several snapshots for one feed: the stream continues from the earliest head", async () => {
    const server = gatedFetch();
    const { c } = client(server.fetch);
    const runs = c.listRuns();
    const inbox = c.listInbox();
    c.subscribe(() => {});
    server.answer("/api/v0/inbox", { body: [], head: "local:52" });
    await inbox;
    await flush();
    expect(FakeEventSource.instances).toHaveLength(0);
    server.answer("/api/v0/runs", { body: [], head: "local:47" });
    await runs;
    await flush();
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:47");
    c.close();
  });

  it("a run's stream continues from the head of that run's snapshot", async () => {
    const server = gatedFetch();
    const { c } = client(server.fetch);
    const detail = c.getRun(VERIFY_ID);
    c.subscribeRun(VERIFY_ID, () => {});
    server.answer(`/api/v0/runs/${VERIFY_ID}`, { body: verifyDetail, head: "local:9" });
    await detail;
    await flush();
    const es = FakeEventSource.latest();
    expect(new URL(es.url, "http://x").pathname).toBe(`/api/v0/runs/${VERIFY_ID}/events`);
    expect(es.lastEventIdParam).toBe("local:9");
    c.close();
  });

  it("a later subscription uses the newest head already read; a failed snapshot leaves it", async () => {
    const server = gatedFetch();
    const { c } = client(server.fetch);
    const first = c.listRuns();
    server.answer("/api/v0/runs", { body: [], head: "local:3" });
    await first;
    const failed = c.listRuns();
    server.answer("/api/v0/runs", { body: { ok: false, error: "down" }, status: 503 });
    await expect(failed).rejects.toThrow("down");
    await flush();
    const off = c.subscribe(() => {});
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:3");
    off();
    c.close();
  });

  it("closing before the snapshot answers opens no stream", async () => {
    const server = gatedFetch();
    const { c } = client(server.fetch);
    const runs = c.listRuns();
    const off = c.subscribe(() => {});
    off();
    server.answer("/api/v0/runs", { body: [], head: "local:8" });
    await runs;
    await flush();
    expect(FakeEventSource.instances).toHaveLength(0);
    c.close();
  });

  it("orders heads only within one node", () => {
    expect(earliestHead(["local:9", "local:12", "local:4"])).toBe("local:4");
    expect(earliestHead(["local:9", "peer:2"])).toBeUndefined();
    expect(earliestHead(["local:9", "odd"])).toBeUndefined();
    expect(earliestHead([])).toBeUndefined();
  });
});

describe("an expired cursor", () => {
  it("after reconnects that never open, the stream continues from a fresh snapshot head", async () => {
    const clock = manualTimers();
    const delivered: string[] = [];
    const resyncs: number[] = [];
    let refreshes = 0;
    const stream = openEventStream({
      url: "/api/v0/events",
      EventSource: FakeEventSource,
      timers: clock.timers,
      backoff: BACKOFF,
      lastEventId: "local:900",
      refreshCursor: async () => {
        refreshes++;
        return "local:5";
      },
      onMessage: (m) => delivered.push(m.id),
      onResync: () => resyncs.push(1),
    });
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:900");
    // The server answers 410 to local:900 (its log was replaced); the browser gives up each time.
    FakeEventSource.latest().dropForGood();
    clock.advance(clock.pendingDelays()[0] ?? 0);
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:900");
    expect(refreshes).toBe(0);
    FakeEventSource.latest().dropForGood();
    clock.advance(clock.pendingDelays()[0] ?? 0);
    expect(refreshes).toBe(1);
    await flush();
    FakeEventSource.latest().dropForGood();
    clock.advance(clock.pendingDelays()[0] ?? 0);
    const es = FakeEventSource.latest();
    expect(es.lastEventIdParam).toBe("local:5");
    es.open();
    expect(resyncs).toEqual([1]);
    // The new log's ids are lower than the stale cursor; they are not mistaken for replays.
    es.onmessage?.({ data: "{}", lastEventId: "local:6" });
    expect(delivered).toEqual(["local:6"]);
    stream.close();
  });

  it("a fresh cursor that arrives after the stream reopened is ignored", async () => {
    const clock = manualTimers();
    let release: (id: string) => void = () => {};
    const stream = openEventStream({
      url: "/api/v0/events",
      EventSource: FakeEventSource,
      timers: clock.timers,
      backoff: BACKOFF,
      lastEventId: "local:10",
      refreshAfter: 1,
      refreshCursor: () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
      onMessage: () => {},
    });
    FakeEventSource.latest().dropForGood();
    clock.advance(clock.pendingDelays()[0] ?? 0);
    const es = FakeEventSource.latest();
    es.open();
    es.onmessage?.({ data: "{}", lastEventId: "local:11" });
    release("local:2");
    await flush();
    es.dropForGood();
    clock.advance(clock.pendingDelays()[0] ?? 0);
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:11");
    stream.close();
  });

  it("the client refreshes a feed's cursor from its snapshot route", async () => {
    const hits: string[] = [];
    const { c, clock } = client(async (input) => {
      hits.push(new URL(input, "http://x").pathname);
      return Response.json([], { headers: { [EVENT_HEAD]: "local:77" } });
    });
    c.subscribeRun(VERIFY_ID, () => {});
    for (let i = 0; i < 2; i++) {
      FakeEventSource.latest().dropForGood();
      clock.advance(clock.pendingDelays()[0] ?? 0);
    }
    await flush();
    expect(hits).toEqual([`/api/v0/runs/${VERIFY_ID}`]);
    FakeEventSource.latest().dropForGood();
    clock.advance(clock.pendingDelays()[0] ?? 0);
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:77");
    c.close();
  });
});
