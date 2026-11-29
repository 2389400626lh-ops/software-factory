import { expect, it } from "vitest";
import {
  mayReadSession,
  outboundContent,
  restrictedBlobResponse,
  restrictedEventVisible,
  restrictedSession,
} from "../src/restricted-access.ts";
import type { ReadModelSource } from "../src/source.ts";
import { sseHub } from "../src/sse.ts";

const hash = `sha256:${"a".repeat(64)}` as const;
it("rechecks rights after cache lookup and excludes restricted sessions and derived outbound content", async () => {
  let calls = 0;
  const response = await restrictedBlobResponse(
    hash,
    "GET",
    async () => ({ state: ++calls === 1 ? "live" : "missing" }),
    async () => ({ content: new TextEncoder().encode("private"), mediaType: "text/plain" }),
  );
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain("private");
  expect(mayReadSession({ read: true, restricted: false }, "restricted")).toBe(false);
  expect(outboundContent("private", ["normal", "restricted"])).toBeUndefined();
});

it("stops catch-up and live transcript delivery when the current grant changes", async () => {
  let allow = true;
  let input!: ReadableStreamDefaultController<string>;
  const session = await restrictedSession(
    async () => allow,
    () =>
      new ReadableStream<string>({
        start(c) {
          input = c;
          c.enqueue("catch-up");
        },
      }),
  );
  const reader = session!.getReader();
  expect(await reader.read()).toEqual({ done: false, value: "catch-up" });
  const pending = reader.read();
  allow = false;
  input.enqueue("private live frame");
  expect((await pending).done).toBe(true);
});

it("emits only allowed log frames when read_restricted is revoked during SSE catch-up", async () => {
  const events = [1, 2].map((seq) => ({
    id: `node:${seq}`,
    type: "artifact.recorded",
    typeVersion: 1,
    payload: {
      manifest: { sensitivity: "restricted", name: seq === 1 ? "visible-first" : "secret-revoked" },
    },
  }));
  let read = false,
    delivered = 0;
  const source = {
    subscribe: () => () => {},
    events: async () => {
      if (read) return { ok: false, error: "unknown_event_id" };
      read = true;
      return { ok: true, events };
    },
  };
  const hub = sseHub(source as unknown as ReadModelSource);
  const reader = hub
    .stream({}, undefined, {
      mayRead: async () => true,
      disclose: async (e) => e,
      visible: async (event) =>
        restrictedEventVisible(
          event,
          { read: true, restricted: ++delivered === 1 },
          () => "restricted",
        ),
    })
    .getReader();
  let wire = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    wire += new TextDecoder().decode(value);
  }
  expect(wire).toContain("visible-first");
  expect(wire).not.toContain("secret-revoked");
  hub.closeAll();
});
