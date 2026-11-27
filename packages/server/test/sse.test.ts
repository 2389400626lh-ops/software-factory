import { API_ROUTES, type EventId, type FactoryEvent } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createApp, memorySource, sseHub } from "../src/index.ts";
import { demoApp, demoEvents, demoLive, OWNER, PORT, readFrames } from "./helpers.ts";

const all = [...demoEvents(), ...demoLive()];
const ids = (events: { id: string }[]) => events.map((e) => e.id);

function app(initial: number) {
  const source = memorySource(all.slice(0, initial), { owner: OWNER });
  const api = createApp({
    source,
    version: "t",
    me: OWNER,
    port: () => PORT,
    sse: { keepaliveMs: 30, stallMs: 300, pageSize: 7 },
  });
  const get = (path: string, lastEventId?: string) =>
    api.fetch(
      new Request(`http://127.0.0.1:${PORT}${path}`, {
        headers: {
          host: `127.0.0.1:${PORT}`,
          ...(lastEventId ? { "last-event-id": lastEventId } : {}),
        },
      }),
    );
  return { source, api, get };
}

describe("SSE: every event", () => {
  it("streams the log from the start with id = event id and data = the event", async () => {
    const { get, api } = app(all.length);
    const res = await get(API_ROUTES.events);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    const { events } = await readFrames(res.body as ReadableStream<Uint8Array>, all.length);
    expect(events.map((e) => e.id)).toEqual(ids(all));
    expect(events.map((e) => e.data)).toEqual(all);
    api.closeStreams();
  });

  it("resumes after Last-Event-ID (header or lastEventId query)", async () => {
    const { get, api } = app(all.length);
    const cut = 20;
    const after = all[cut - 1]?.id as string;
    const viaHeader = await get(API_ROUTES.events, after);
    const a = await readFrames(viaHeader.body as ReadableStream<Uint8Array>, all.length - cut);
    expect(ids(a.events)).toEqual(ids(all.slice(cut)));
    const viaQuery = await get(`${API_ROUTES.events}?lastEventId=${encodeURIComponent(after)}`);
    const b = await readFrames(viaQuery.body as ReadableStream<Uint8Array>, all.length - cut);
    expect(ids(b.events)).toEqual(ids(all.slice(cut)));
    api.closeStreams();
  });

  it("400 for a malformed Last-Event-ID, 410 for an unknown one", async () => {
    const { get } = app(all.length);
    const bad = await get(API_ROUTES.events, "nope");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: expect.stringMatching(/malformed/) });
    const gone = await get(API_ROUTES.events, "other:5");
    expect(gone.status).toBe(410);
    expect(await gone.json()).toEqual({ ok: false, error: expect.stringMatching(/unknown/) });
  });

  it("delivers events appended after the client caught up", async () => {
    const seed = demoEvents();
    const { get, source, api } = app(seed.length);
    const res = await get(API_ROUTES.events, seed.at(-1)?.id);
    const reading = readFrames(res.body as ReadableStream<Uint8Array>, demoLive().length);
    await new Promise((r) => setTimeout(r, 20));
    for (const e of demoLive()) source.append([e]);
    expect(ids((await reading).events)).toEqual(ids(demoLive()));
    api.closeStreams();
  });

  it("sends keepalive comments and a retry hint", async () => {
    const { get, api } = app(all.length);
    const res = await get(API_ROUTES.events, all.at(-1)?.id);
    const text = new TextDecoder();
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let seen = "";
    const deadline = Date.now() + 1000;
    while (!seen.includes(": keepalive\n\n") && Date.now() < deadline)
      seen += text.decode((await reader.read()).value);
    expect(seen.startsWith("retry: 2000\n\n")).toBe(true);
    expect(seen).toContain(": keepalive\n\n");
    api.closeStreams();
  });

  it("ends every stream cleanly on shutdown and refuses new ones", async () => {
    const { get, api } = app(all.length);
    const res = await get(API_ROUTES.events, all.at(-1)?.id);
    const reading = readFrames(res.body as ReadableStream<Uint8Array>, 1, 1000);
    await new Promise((r) => setTimeout(r, 20));
    expect(api.streams()).toBe(1);
    api.closeStreams();
    expect((await reading).done).toBe(true);
    expect(api.streams()).toBe(0);
    const later = await get(API_ROUTES.events);
    expect((await readFrames(later.body as ReadableStream<Uint8Array>, 1, 500)).done).toBe(true);
  });
});

describe("SSE: one run", () => {
  it("streams only that run's events and resumes within them", async () => {
    const { get, api } = app(all.length);
    const mine = all.filter((e) => e.stream === "run:r_demo925");
    const path = API_ROUTES.runEvents.replace(":id", "r_demo925");
    const first = await readFrames(
      (await get(path)).body as ReadableStream<Uint8Array>,
      mine.length,
    );
    expect(ids(first.events)).toEqual(ids(mine));
    const resumed = await get(path, mine[3]?.id);
    const rest = await readFrames(resumed.body as ReadableStream<Uint8Array>, mine.length - 4);
    expect(ids(rest.events)).toEqual(ids(mine.slice(4)));
    api.closeStreams();
  });

  it("404 for an unknown run", async () => {
    const { get } = app(all.length);
    expect((await get(API_ROUTES.runEvents.replace(":id", "r_nope"))).status).toBe(404);
  });
});

describe("SSE resume property", () => {
  it("reconnecting with Last-Event-ID yields exactly the log, with appends during the gaps", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: all.length }),
        // Each step: read up to n events, then append k more while disconnected.
        fc.array(fc.record({ read: fc.nat(12), append: fc.nat(9) }), {
          minLength: 1,
          maxLength: 8,
        }),
        fc.option(fc.constantFrom("r_demo913", "r_demo925", "r_demo917"), { nil: undefined }),
        async (initial, steps, runId) => {
          const { get, source, api } = app(initial);
          let appended = initial;
          let last: string | undefined;
          const received: FactoryEvent[] = [];
          const path = runId ? API_ROUTES.runEvents.replace(":id", runId) : API_ROUTES.events;
          for (const step of steps) {
            const res = await get(path, last);
            if (res.status === 404) {
              // The run is not in the log yet; it must not be in what was appended either.
              expect(all.slice(0, appended).some((e) => e.stream === `run:${runId}`)).toBe(false);
            } else {
              expect(res.status).toBe(200);
              // Append while this connection is reading, too.
              const during = all.slice(appended, appended + 2);
              source.append(during);
              appended += during.length;
              const got = await readFrames(res.body as ReadableStream<Uint8Array>, step.read, 60);
              received.push(...got.events.map((e) => e.data));
              if (got.events.length > 0) last = got.events.at(-1)?.id;
              await res.body?.cancel();
            }
            const more = all.slice(appended, appended + step.append);
            source.append(more);
            appended += more.length;
          }
          // Drain to the end.
          const res = await get(path, last);
          if (res.status === 200) {
            const expected = all
              .slice(0, appended)
              .filter((e) => !runId || e.stream === `run:${runId}`);
            const rest = await readFrames(
              res.body as ReadableStream<Uint8Array>,
              expected.length - received.length,
              500,
            );
            received.push(...rest.events.map((e) => e.data));
            expect(ids(received)).toEqual(ids(expected));
          }
          api.closeStreams();
        },
      ),
      { numRuns: 40 },
    );
  }, 60_000);
});

describe("SSE backpressure", () => {
  it("bounds the queue of a client that stops reading, then drops it", async () => {
    const source = memorySource(all, { owner: OWNER });
    const hub = sseHub(source, { keepaliveMs: 10, stallMs: 100, highWaterMark: 4096, pageSize: 4 });
    const reader = hub.stream({}).getReader();
    const started = Date.now();
    // Never read while the stall timer runs.
    await new Promise((r) => setTimeout(r, 30));
    expect(hub.size()).toBe(1);
    await new Promise((r) => setTimeout(r, 250));
    expect(hub.size()).toBe(0);
    // Now drain what was queued: it must be bounded, and the stream must end in an error.
    let queued = 0;
    let error: unknown;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        queued += value.byteLength;
      }
    } catch (e) {
      error = e;
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(String(error)).toMatch(/stopped reading .* Last-Event-ID/);
    // At most the high-water mark plus one page of events, out of the whole log.
    const total = all.reduce((n, e) => n + JSON.stringify(e).length, 0);
    const page = Math.max(...all.map((e) => JSON.stringify(e).length + 40)) * 4;
    expect(queued).toBeLessThanOrEqual(4096 + page);
    expect(queued).toBeLessThan(total);
  });

  it("keeps a client that reads, however long the stream", async () => {
    const big = memorySource(all, { owner: OWNER });
    const hub = sseHub(big, { keepaliveMs: 10, stallMs: 60, highWaterMark: 1024, pageSize: 2 });
    const { events } = await readFrames(hub.stream({}), all.length, 3000);
    expect(events).toHaveLength(all.length);
    expect(hub.size()).toBe(1);
    hub.closeAll();
  });
});

describe("SSE through createApp", () => {
  it("serves the demo stream", async () => {
    const { request, api } = demoApp();
    const res = await request(API_ROUTES.events);
    const { events } = await readFrames(res.body as ReadableStream<Uint8Array>, 5);
    expect(events).toHaveLength(5);
    api.closeStreams();
  });
});

describe("SSE: access on an idle stream", () => {
  it("re-checks access on keepalive and closes once the viewer may no longer read", async () => {
    const source = memorySource(all, { owner: OWNER });
    const hub = sseHub(source, { keepaliveMs: 20, stallMs: 1000 });
    let allowed = true;
    let checks = 0;
    const body = hub.stream({ after: all.at(-1)?.id as EventId }, undefined, {
      mayRead: async () => {
        checks++;
        return allowed;
      },
      disclose: async (event) => (allowed ? event : null),
    });
    const open = await readFrames(body, 1, 100);
    expect(open.done).toBe(false);
    expect(open.comments).toContain("keepalive");
    // A session expires with no events arriving: the next keepalive ends the stream.
    allowed = false;
    const before = checks;
    expect((await readFrames(body, 1, 1000)).done).toBe(true);
    expect(checks).toBeGreaterThan(before);
    expect(hub.size()).toBe(0);
  });
});
