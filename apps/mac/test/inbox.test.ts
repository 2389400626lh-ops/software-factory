import type { InboxItem, Principal } from "@agentrail/contracts";
import { createApp, demoData, memorySource, toEvents } from "@agentrail/server";
import { afterEach, describe, expect, it } from "vitest";
import { type InboxUpdate, inboxTracker, type WatchState, watchInbox } from "../src/inbox.ts";

const OWNER: Principal = { kind: "user", id: "owner", displayName: "Local owner" };
const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const PORT = 7347;
const BASE = `http://127.0.0.1:${PORT}`;

function item(id: string, mine = true): InboxItem {
  return { id, mine, run: { id: `r_${id}` } } as unknown as InboxItem;
}

describe("inboxTracker", () => {
  it("counts the owner's items and reports nothing as new in the first snapshot", () => {
    const t = inboxTracker();
    const u = t.update([item("a"), item("b"), item("c", false)]);
    expect(u.count).toBe(2);
    expect(u.added).toEqual([]);
  });

  it("reports items that weren't there before, and only the owner's", () => {
    const t = inboxTracker();
    t.update([item("a")]);
    const u = t.update([item("a"), item("b"), item("x", false)]);
    expect(u.count).toBe(2);
    expect(u.added.map((i) => i.id)).toEqual(["b"]);
    expect(t.update([item("a"), item("b")]).added).toEqual([]);
  });

  it("treats an item that left and came back as new again", () => {
    const t = inboxTracker();
    t.update([item("a")]);
    t.update([]);
    expect(t.update([item("a")]).added.map((i) => i.id)).toEqual(["a"]);
  });

  it("starts a new baseline after reset", () => {
    const t = inboxTracker();
    t.update([item("a")]);
    t.reset();
    expect(t.update([item("a"), item("b")]).added).toEqual([]);
  });
});

// The watcher against the real server (packages/server), reached in-process: the demo log
// without run #902, then #902's events appended live, which block it.
describe("watchInbox over API v0", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  function server() {
    const { seed } = demoData(NOW, OWNER);
    const held = (f: (typeof seed)[number]) => JSON.stringify(f).includes("r_demo902");
    const first = toEvents(seed.filter((f) => !held(f)));
    // #902's events follow the rest in the log, later in time, as a live append would.
    const later = toEvents(
      seed.filter(held).map((f, i) => ({ ...f, at: NOW + 60_000 + i })),
      "demo",
      first.length + 1,
    );
    const source = memorySource(first, { owner: OWNER, now: () => NOW });
    const api = createApp({
      source,
      version: "0.0.0-test",
      me: OWNER,
      port: () => PORT,
      sse: { keepaliveMs: 50, stallMs: 1000 },
    });
    cleanups.push(() => api.closeStreams());
    const requests: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname} ${new Headers(init?.headers).get("last-event-id") ?? "-"}`);
      const headers = new Headers(init?.headers);
      headers.set("host", `127.0.0.1:${PORT}`);
      return api.fetch(new Request(url.href, { ...init, headers }));
    }) as typeof fetch;
    const appendLater = () => source.append(later);
    return { fakeFetch, appendLater, requests };
  }

  function until<T>(read: () => T | undefined, ms = 3000): Promise<T> {
    const deadline = Date.now() + ms;
    return new Promise((resolve, reject) => {
      const tick = () => {
        const v = read();
        if (v !== undefined) return resolve(v);
        if (Date.now() > deadline) return reject(new Error("timed out"));
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  it("counts the inbox, then reports the item a live event adds", async () => {
    const { fakeFetch, appendLater, requests } = server();
    const updates: InboxUpdate[] = [];
    const states: WatchState[] = [];
    const watch = watchInbox({
      baseUrl: BASE,
      fetch: fakeFetch,
      coalesceMs: 20,
      onUpdate: (u) => updates.push(u),
      onState: (s) => states.push(s),
    });
    cleanups.push(() => watch.stop());

    const firstUpdate = await until(() => updates[0]);
    expect(firstUpdate.count).toBe(4);
    expect(firstUpdate.added).toEqual([]);
    await until(() => (states.includes("live") ? true : undefined));
    // The stream resumed from the snapshot's head, not from the start of the log.
    const eventsRequest = requests.find((r) => r.startsWith("/api/v0/events"));
    expect(eventsRequest).toMatch(/^\/api\/v0\/events demo:\d+$/);

    appendLater();
    const grown = await until(() => updates.find((u) => u.count === 5));
    expect(grown.added.map((i) => i.id)).toEqual(["blocked:r_demo902"]);
    expect(grown.added[0]?.run.id).toBe("r_demo902");
    // Many events, few re-reads: they were coalesced.
    expect(updates.length).toBeLessThan(5);
  });

  it("retries with backoff while the engine is unreachable, then connects", async () => {
    const { fakeFetch } = server();
    let down = 2;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (down > 0) {
        down--;
        throw new TypeError("connection refused");
      }
      return fakeFetch(input, init);
    }) as typeof fetch;
    const updates: InboxUpdate[] = [];
    const states: WatchState[] = [];
    const watch = watchInbox({
      baseUrl: BASE,
      fetch: flaky,
      minBackoffMs: 5,
      random: () => 0.5,
      onUpdate: (u) => updates.push(u),
      onState: (s) => states.push(s),
    });
    cleanups.push(() => watch.stop());
    const u = await until(() => updates[0]);
    expect(u.count).toBe(4);
    expect(states.slice(0, 3)).toEqual(["connecting", "retrying", "retrying"]);
  });

  it("stops: no more updates or requests", async () => {
    const { fakeFetch, appendLater, requests } = server();
    const updates: InboxUpdate[] = [];
    const states: WatchState[] = [];
    const watch = watchInbox({
      baseUrl: BASE,
      fetch: fakeFetch,
      coalesceMs: 5,
      onUpdate: (u) => updates.push(u),
      onState: (s) => states.push(s),
    });
    await until(() => (states.includes("live") ? true : undefined));
    watch.stop();
    await until(() => (states.includes("stopped") ? true : undefined));
    const seen = requests.length;
    appendLater();
    await new Promise((r) => setTimeout(r, 100));
    expect(requests.length).toBe(seen);
    expect(updates.length).toBe(1);
  });
});
