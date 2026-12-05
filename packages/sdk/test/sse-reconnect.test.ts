import { expect, it, vi } from "vitest";
import { createClient, streamEventsWithReconnect } from "../src/index.ts";

const event = {
  id: "demo:1",
  node: "demo",
  seq: 1,
  hlc: "0000000000000001-00000000-demo",
  actor: { kind: "system", component: "test" },
  stream: "run:r_demo",
  type: "test.recorded",
  typeVersion: 1,
  occurredAt: "2026-11-24T00:00:00Z",
  payload: {},
};

it("resumes from the last event and caps backoff across consecutive failures", async () => {
  const ids: (string | null)[] = [];
  const delays: number[] = [];
  const onEvent = vi.fn();
  const client = createClient({
    bearer: "test-token-sse",
    fetch: async (url, init) => {
      expect(new URL(url).search).toBe("");
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer test-token-sse");
      ids.push(headers.get("last-event-id"));
      if (ids.length === 1) {
        return new Response(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (ids.length === 2) throw new TypeError("disconnected");
      return new Response(null, { status: ids.length === 5 ? 403 : 503 });
    },
  });
  await streamEventsWithReconnect(client, {
    lastEventId: "demo:0",
    initialBackoffMs: 10,
    maxBackoffMs: 25,
    sleep: async (ms) => {
      delays.push(ms);
    },
    onEvent,
  });
  expect(ids).toEqual(["demo:0", "demo:1", "demo:1", "demo:1", "demo:1"]);
  expect(delays).toEqual([10, 20, 25, 25]);
  expect(onEvent.mock.calls).toEqual([[event]]);
});

it.each([401, 403])("stops on HTTP %i without sleeping", async (status) => {
  const fetch = vi.fn(async () => new Response(null, { status }));
  const sleep = vi.fn(async () => {});
  const onStatus = vi.fn();
  await streamEventsWithReconnect(createClient({ fetch }), { sleep, onStatus });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
  expect(onStatus.mock.calls).toEqual([["connecting"], ["unauthorized"], ["stopped"]]);
});

it("exits a pending reconnect delay immediately on abort", async () => {
  const controller = new AbortController();
  const sleeping = Promise.withResolvers<void>();
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  const stream = streamEventsWithReconnect(createClient({ fetch }), {
    signal: controller.signal,
    sleep: () => {
      sleeping.resolve();
      return new Promise<void>(() => {});
    },
  });
  await sleeping.promise;
  controller.abort();
  await stream;
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("retries an SSE 401 once with a fresh Bearer token", async () => {
  let bearer = "test-token-old";
  const refresh = vi.fn(async () => {
    bearer = "test-token-new";
    return true;
  });
  const authorizations: (string | null)[] = [];
  const client = createClient({
    bearer: "test-token-static",
    getBearer: async () => bearer,
    onUnauthorized: refresh,
    fetch: async (url, init) => {
      expect(new URL(url).search).toBe("");
      authorizations.push(new Headers(init.headers).get("authorization"));
      return new Response(null, { status: 401 });
    },
  });
  await streamEventsWithReconnect(client);
  expect(authorizations).toEqual(["Bearer test-token-old", "Bearer test-token-new"]);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("stops opening immediately on abort and cancels a late response body", async () => {
  const controller = new AbortController();
  const opening = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const cancelled = Promise.withResolvers<void>();
  const sleep = vi.fn(async () => {});
  const client = createClient({
    fetch: () => {
      opening.resolve();
      return response.promise;
    },
  });
  const stream = streamEventsWithReconnect(client, { signal: controller.signal, sleep });
  await opening.promise;
  controller.abort();
  await stream;
  expect(sleep).not.toHaveBeenCalled();
  response.resolve(new Response(new ReadableStream({ cancel: () => cancelled.resolve() })));
  await cancelled.promise;
});

it("does not reconnect after an explicit server end event", async () => {
  const onEnd = vi.fn();
  const sleep = vi.fn(async () => {});
  const client = createClient({
    fetch: async () =>
      new Response("event: end\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream" },
      }),
  });
  await streamEventsWithReconnect(client, { onEnd, sleep });
  expect(onEnd).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});
