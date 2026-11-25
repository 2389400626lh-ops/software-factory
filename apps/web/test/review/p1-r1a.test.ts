import { expect, it } from "vitest";
import { createHttpClient } from "../../src/data/http-client.ts";
import { FakeEventSource } from "../fake-server.ts";

it.skip("WEB-01: the first subscription continues from the runs snapshot's event head", async () => {
  FakeEventSource.reset();
  const client = createHttpClient({
    me: { kind: "user", id: "owner" },
    EventSource: FakeEventSource,
    fetch: async () => Response.json([], { headers: { "x-factory-event-head": "local:112" } }),
  });
  try {
    expect(await client.listRuns()).toEqual([]);
    client.subscribe(() => {});
    expect(FakeEventSource.latest().lastEventIdParam).toBe("local:112");
  } finally {
    client.close();
  }
});
