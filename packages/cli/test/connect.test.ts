// Synthetic owner-socket stream for the factory connect flow (RFC 8628).
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionHandler } from "@agentrail/broker/connections";
import { oauthFixture, subject } from "@agentrail/broker/testing/oauth-fixture";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { connectCommand } from "../src/connect.ts";

describe("factory connect", () => {
  it("defaults to a personal browser flow and rejects unknown input", () => {
    expect(parseArgs(["connect", "tracker"])).toEqual({
      command: "connect",
      args: { server: "tracker", team: false, device: false },
    });
    expect(parseArgs(["connect", "tracker", "--subject", "user:someone"]).command).toBe("error");
  });
  it("connects over solo loopback using the port reported by factory up", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sf-p2-f47-connect-"));
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const accepted =
        req.method === "POST" &&
        req.url === "/api/v0/connections/tracker/own/device" &&
        req.headers.origin === `http://${req.headers.host}`;
      res.end(accepted ? '{"connected":true}\n' : '{"error":"unexpected request"}\n');
    });
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing loopback address");
      const parsed = parseArgs(["connect", "tracker", "--device", "--port", String(address.port)]);
      expect(parsed.command).toBe("connect");
      if (parsed.command !== "connect") return;
      const messages: string[] = [];
      const say = (message: string) => messages.push(message);
      expect(await connectCommand(parsed.args, join(directory, "owner.sock"), say, say)).toBe(0);
      expect(messages).toEqual(["Connected tracker."]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("shows device instructions before waiting for completion on the owner socket", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sf29-"));
    const path = join(directory, "owner.sock");
    const promptSeen = Promise.withResolvers<void>();
    const seen: string[] = [];
    let route: string | undefined;
    const server = createServer(async (req, res) => {
      route = req.url;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({ prompt: { url: "https://as.example.test/verify", userCode: "TEST-CODE" } })}\n`,
      );
      await promptSeen.promise;
      res.end('{"connected":true}\n');
    });
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(path, resolve),
    );
    try {
      const parsed = parseArgs(["connect", "--team", "--socket", path, "tracker", "--device"]);
      if (parsed.command !== "connect") throw new Error("connect did not parse");
      const outcome = await connectCommand(
        parsed.args,
        path,
        (text) => {
          seen.push(text);
          promptSeen.resolve();
        },
        (text) => seen.push(text),
      );
      expect(outcome).toBe(0);
      expect(route).toBe("/api/v0/connections/tracker/team/device");
      expect(seen).toEqual([
        "Open https://as.example.test/verify and enter TEST-CODE",
        "Connected tracker.",
      ]);
    } finally {
      promptSeen.resolve();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("connects from the owner socket through browser consent into the broker", async () => {
    const cleanup: (() => Promise<void>)[] = [];
    try {
      const f = await oauthFixture(cleanup);
      const path = join(f.rt.registrationDirectory, "owner.sock");
      const handler = connectionHandler({
        ...f.rt,
        servers: new Map([["tracker", f.config]]),
        authorize: async () => subject,
      });
      const server = createServer(async (req, res) => {
        const result = await handler(new Request(`http://localhost${req.url}`, { method: "POST" }));
        res.writeHead(result.status, { "content-type": "application/x-ndjson" });
        const reader = result.body?.getReader();
        if (reader)
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            res.write(next.value);
          }
        res.end();
      });
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(path, resolve),
      );
      cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      let browser: Promise<number> | undefined;
      const messages: string[] = [];
      const outcome = await connectCommand(
        { server: "tracker", device: false, team: false },
        path,
        (text) => {
          if (text.startsWith("Open ")) {
            browser = fetch(text.slice(5)).then(
              (res) => res.status,
              () => 0,
            );
          } else messages.push(text);
        },
        (text) => messages.push(text),
      );
      expect(await browser).toBe(200);
      expect(outcome).toBe(0);
      expect(messages).toEqual(["Connected tracker."]);
      expect(await f.broker.preflight(subject, [f.config])).toEqual([]);
    } finally {
      while (cleanup.length) await cleanup.pop()?.();
    }
  });
});
