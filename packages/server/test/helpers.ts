import type { FactoryEvent, Principal } from "@agentrail/contracts";
import { createApp, demoData, memorySource, toEvents } from "../src/index.ts";

export const OWNER: Principal = { kind: "user", id: "owner", displayName: "Local owner" };
export const NOW = Date.parse("2026-11-24T12:00:00.000Z");
export const PORT = 7347;
export const ORIGIN = `http://127.0.0.1:${PORT}`;

/** The demo seed as full envelopes. */
export function demoEvents(): FactoryEvent[] {
  return toEvents(demoData(NOW, OWNER).seed);
}

/** The demo's live tail as envelopes that follow the seed. */
export function demoLive(): FactoryEvent[] {
  const { seed, live } = demoData(NOW, OWNER);
  return toEvents(
    [...seed, ...live.map((f, i) => ({ ...f, at: NOW + (i + 1) * 1000 }))],
    "demo",
  ).slice(seed.length);
}

/** An app over the demo seed, reached in-process with `request`. */
export function demoApp(options: Partial<Parameters<typeof createApp>[0]> = {}) {
  const source = memorySource(demoEvents(), { owner: OWNER, now: () => NOW });
  const api = createApp({
    source,
    version: "0.0.0-test",
    me: OWNER,
    port: () => PORT,
    sse: { keepaliveMs: 50, stallMs: 200 },
    ...options,
  });
  function request(path: string, init: RequestInit & { host?: string } = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("host")) headers.set("host", init.host ?? `127.0.0.1:${PORT}`);
    return api.fetch(new Request(`http://127.0.0.1:${PORT}${path}`, { ...init, headers }));
  }
  return { api, source, request };
}

/** Reads SSE frames from a stream until `count` events arrived or `ms` elapsed. */
export async function readFrames(
  body: ReadableStream<Uint8Array>,
  count: number,
  ms = 2000,
): Promise<{ events: { id: string; data: FactoryEvent }[]; comments: string[]; done: boolean }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: { id: string; data: FactoryEvent }[] = [];
  const comments: string[] = [];
  let buffer = "";
  let done = false;
  const deadline = Date.now() + ms;
  while (events.length < count && Date.now() < deadline) {
    // A stream the server cuts while it shuts down ends the read with an error ("other side
    // closed", "terminated") rather than a clean end; either way the stream has ended.
    const chunk = await Promise.race([
      reader.read().catch(() => ({ done: true as const, value: undefined })),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), deadline - Date.now())),
    ]);
    if (chunk === "timeout") break;
    if (chunk.done) {
      done = true;
      break;
    }
    buffer += decoder.decode(chunk.value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let id = "";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) comments.push(line.slice(1).trim());
        else if (line.startsWith("id: ")) id = line.slice(4);
        else if (line.startsWith("data: ")) data += line.slice(6);
      }
      if (data) events.push({ id, data: JSON.parse(data) as FactoryEvent });
      end = buffer.indexOf("\n\n");
    }
  }
  reader.releaseLock();
  return { events, comments, done };
}
