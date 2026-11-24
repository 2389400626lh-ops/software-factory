import { connect } from "node:net";
import { API_ROUTES, type FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { memorySource, PortInUseError, type Serve, startServer } from "../src/index.ts";
import { serveNode } from "../src/serve-node.ts";
import { demoEvents, OWNER, readFrames } from "./helpers.ts";

const adapters: [string, () => Promise<Serve>][] = [["node:http", async () => serveNode]];
if (process.versions.bun)
  adapters.push(["Bun.serve", async () => (await import("../src/serve-bun.ts")).serveBun]);

/** Sends raw HTTP, so the Host header is exactly what we say. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    let out = "";
    socket.on("data", (d) => {
      out += d.toString();
    });
    socket.on("end", () => resolve(out));
    socket.on("error", reject);
    setTimeout(() => {
      socket.destroy();
      resolve(out);
    }, 1000);
  });
}

/** Many valid events, for filling socket buffers. */
function flood(count: number, from: number): FactoryEvent[] {
  const template = demoEvents().find((e) => e.type === "gate.result_recorded") as FactoryEvent;
  const pad = "x".repeat(2000);
  return Array.from({ length: count }, (_, i) => {
    const seq = from + i;
    return {
      ...template,
      id: `flood:${seq}`,
      node: "flood",
      seq,
      payload: { ...(template.payload as object), summary: pad },
    } as FactoryEvent;
  });
}

for (const [name, load] of adapters)
  describe(`serving on ${name}`, () => {
    async function start(events = demoEvents()) {
      const source = memorySource(events, { owner: OWNER, validateEvents: false });
      const server = await startServer({
        serve: await load(),
        source,
        version: "t",
        me: OWNER,
        port: 0,
        sse: { keepaliveMs: 50, stallMs: 300 },
      });
      return { server, source };
    }

    it("binds 127.0.0.1 on a free port and answers", async () => {
      const { server } = await start();
      try {
        expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
        expect(server.port).toBeGreaterThan(0);
        const res = await fetch(`${server.url}${API_ROUTES.health}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, mode: "local" });
      } finally {
        await server.close();
      }
    });

    it("rejects a foreign Host header on the wire", async () => {
      const { server } = await start();
      try {
        const bad = await raw(
          server.port,
          `GET /api/v0/runs HTTP/1.1\r\nHost: evil.example:${server.port}\r\nConnection: close\r\n\r\n`,
        );
        expect(bad).toMatch(/^HTTP\/1\.1 403/);
        expect(bad).toContain("host not allowed");
        const good = await raw(
          server.port,
          `GET /api/v0/health HTTP/1.1\r\nHost: localhost:${server.port}\r\nConnection: close\r\n\r\n`,
        );
        expect(good).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        await server.close();
      }
    });

    it("reports a port that is in use", async () => {
      const { server } = await start();
      try {
        await expect(
          startServer({
            serve: await load(),
            source: memorySource(),
            version: "t",
            me: OWNER,
            port: server.port,
          }),
        ).rejects.toBeInstanceOf(PortInUseError);
      } finally {
        await server.close();
      }
    });

    it("streams SSE and ends streams on close", async () => {
      const { server } = await start();
      const res = await fetch(`${server.url}${API_ROUTES.events}`);
      expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      const { events } = await readFrames(res.body as ReadableStream<Uint8Array>, 3);
      expect(events.slice(0, 3).map((e) => e.id)).toEqual(
        demoEvents()
          .slice(0, 3)
          .map((e) => e.id),
      );
      expect(server.streams()).toBe(1);
      const started = Date.now();
      const reading = readFrames(res.body as ReadableStream<Uint8Array>, 1_000_000, 3000);
      await server.close();
      const rest = await reading;
      expect(rest.done).toBe(true);
      expect(Date.now() - started).toBeLessThan(2500);
      expect(server.streams()).toBe(0);
    });

    it("drops a client that stops reading instead of buffering", async () => {
      const seed = demoEvents();
      const { server, source } = await start(seed);
      try {
        const socket = connect(server.port, "127.0.0.1");
        await new Promise<void>((r) => socket.once("connect", () => r()));
        socket.write(
          `GET ${API_ROUTES.events} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nLast-Event-ID: ${seed.at(-1)?.id}\r\n\r\n`,
        );
        // Read the headers, then stop reading.
        await new Promise<void>((r) => socket.once("data", () => r()));
        socket.pause();
        expect(server.streams()).toBe(1);
        // About 40 MB of events, far beyond socket buffers.
        let seq = 1;
        for (let i = 0; i < 20; i++) {
          source.append(flood(1000, seq));
          seq += 1000;
          await new Promise((r) => setTimeout(r, 5));
        }
        const deadline = Date.now() + 5000;
        while (server.streams() > 0 && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, 25));
        expect(server.streams()).toBe(0);
        socket.destroy();
      } finally {
        await server.close();
      }
    }, 15_000);
  });
