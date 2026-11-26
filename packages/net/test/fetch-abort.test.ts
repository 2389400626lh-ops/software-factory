// `NetClient.fetch` with a per-request timeout and an abort signal (ADR-0013 condition 3): a
// long-poll outlives the client's 10 s default, and aborting one closes its HTTP request, so
// factory-net stops proxying it.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNetClient } from "../src/index.ts";

let dir: string;
let socketPath: string;
let server: Server;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let requests: number;
/** Resolves when the server sees the current request's connection close. */
let closed: Promise<void>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fn-"));
  socketPath = join(dir, "api.sock");
  requests = 0;
  handler = (_req, res) => res.end("ok");
  let seen: () => void = () => {};
  closed = new Promise<void>((resolve) => {
    seen = resolve;
  });
  server = createServer((req, res) => {
    requests++;
    res.on("close", () => {
      if (!res.writableEnded) seen();
    });
    req.resume();
    req.on("end", () => handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const within = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms)),
  ]);

describe("fetch with a timeout and an abort signal", () => {
  it("takes a per-request timeout longer than the client's", async () => {
    handler = (_req, res) => setTimeout(() => res.end("late"), 250);
    const client = createNetClient({ socketPath, timeoutMs: 50 });
    const short = await client.fetch("http://mini/sync/v1/log?waitMs=30000");
    expect(!short.ok && short.error.code).toBe("timeout");
    const long = await client.fetch("http://mini/sync/v1/log?waitMs=30000", { timeoutMs: 5000 });
    expect(long.ok && long.value.text()).toBe("late");
  });

  it("takes a per-request timeout shorter than the client's", async () => {
    handler = () => {}; // never answers
    const started = Date.now();
    const r = await createNetClient({ socketPath }).fetch("http://mini/", { timeoutMs: 80 });
    expect(!r.ok && r.error.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("cancels the HTTP request of an aborted long-poll", async () => {
    handler = () => {}; // a long-poll with nothing to say
    const abort = new AbortController();
    const pending = createNetClient({ socketPath, timeoutMs: 60_000 }).fetch(
      "http://mini/sync/v1/log?waitMs=30000",
      { signal: abort.signal },
    );
    // Wait until the server holds the request, then give up on it.
    while (requests === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    abort.abort();
    const r = await within(pending, 2000, "the aborted fetch never settled");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.code).toBe("aborted");
    // The server sees the connection go away: nothing keeps the proxied call alive.
    await within(closed, 2000, "the server never saw the request close");
  });

  it("sends nothing when the signal is already aborted", async () => {
    const r = await createNetClient({ socketPath }).fetch("http://mini/", {
      signal: AbortSignal.abort(),
    });
    expect(!r.ok && r.error.code).toBe("aborted");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests).toBe(0);
  });

  it("keeps an answer that arrived before the abort", async () => {
    const abort = new AbortController();
    const r = await createNetClient({ socketPath }).fetch("http://mini/", { signal: abort.signal });
    abort.abort();
    expect(r.ok && r.value.text()).toBe("ok");
  });
});
