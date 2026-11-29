import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { LOCAL_OWNER, memorySource, startServer } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { describe, expect, it, vi } from "vitest";
import { ownerLoginUrl, ownerTransport } from "../src/auth.ts";
import { connectionConfig } from "../src/config.ts";
import { type WatchState, watchInbox } from "../src/inbox.ts";
import { connectionLine } from "../src/present.ts";
import { superviseEngine } from "../src/supervisor.ts";

async function until(check: () => boolean) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Watcher timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("Mac team connections", () => {
  it("defaults to solo and recognizes coordinator and replica state directories", async () => {
    const dir = await mkdtemp("/tmp/sf-mac-");
    try {
      expect(connectionConfig(["--demo"], dir).mode).toBe("solo");
      await writeFile(join(dir, "coordinator.json"), "{}");
      const coordinator = connectionConfig([], dir);
      expect(coordinator.mode).toBe("coordinator");
      expect(coordinator.coordinatorArgs).toEqual(["--agents", "--serve-workers"]);
      expect(coordinator.ownerSocket).toBe(join(dir, "owner.sock"));
      await writeFile(join(dir, "replica.json"), "{}");
      expect(connectionConfig([], dir).mode).toBe("replica");
      expect(() =>
        connectionConfig(["--replica", "--replica-url", "https://remote.test"], dir),
      ).toThrow();
      expect(() =>
        connectionConfig(["--coordinator-url", "https://remote.test/login?code=test"], dir),
      ).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never spawns or signals a child when attaching", async () => {
    const spawn = vi.fn(() => {
      throw new Error("unexpected spawn");
    });
    const supervisor = superviseEngine({
      command: ["factory"],
      attachUrl: "https://factory.test",
      spawn,
    });
    supervisor.start();
    expect(supervisor.status.url).toBe("https://factory.test");
    await supervisor.restart();
    await supervisor.stop();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("uses the private owner socket for login, snapshot and resumed SSE", async () => {
    const dir = await mkdtemp("/tmp/sf-mac-");
    const path = join(dir, "owner.sock");
    const origin = "http://127.0.0.1:7347";
    const code = "test-token-single-use";
    let resumes = 0;
    let proof = false;
    const server = createServer((req, res) => {
      if (req.headers.host !== "localhost" || req.headers.origin !== "http://localhost") {
        res.writeHead(403).end();
      } else if (req.url === "/api/v0/login/code" && req.method === "POST") {
        proof = true;
        res.end(
          JSON.stringify({
            code,
            url: `${origin}/login?code=${code}`,
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }),
        );
      } else if (req.url === "/api/v0/inbox") {
        res.setHeader("x-factory-event-head", "node:42");
        res.end("[]");
      } else if (req.url === "/api/v0/events" && req.headers["last-event-id"] === "node:42") {
        resumes++;
        res.writeHead(200, { "content-type": "text/event-stream" }).end(": ping\n\n");
      } else res.writeHead(404).end();
    });
    let watch: ReturnType<typeof watchInbox> | undefined;
    const transport = ownerTransport(path);
    try {
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(path, resolve),
      );
      await chmod(path, 0o600);
      const url = await ownerLoginUrl(origin, transport);
      expect(proof && new URL(url).searchParams.get("code") === code).toBe(true);
      await expect(ownerLoginUrl("http://127.0.0.1:7349", transport)).rejects.toThrow(
        /^Owner login unavailable\./,
      );
      const diagnostics: string[] = [];
      watch = watchInbox({
        baseUrl: origin,
        transport,
        minBackoffMs: 5,
        onUpdate: () => {},
        onState: (s, d) => diagnostics.push(s + (d ?? "")),
      });
      await until(() => resumes >= 2);
      expect(diagnostics.join(" ").includes(code)).toBe(false);
      await chmod(path, 0o666);
      await expect(ownerLoginUrl(origin, transport)).rejects.toThrow("0600");
    } finally {
      watch?.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("opens a single-use browser session against the team server", async () => {
    const dir = await mkdtemp("/tmp/sf-mac-");
    const ownerSocket = join(dir, "owner.sock");
    const server = await startServer({
      serve: serveNode,
      port: 0,
      ownerSocket,
      source: memorySource([]),
      me: LOCAL_OWNER,
      version: "test",
      team: {
        node: "factory",
        directory: () => ({
          owner: "owner",
          groups: [],
          bindings: [],
          users: [{ id: "owner", identities: [], roles: ["admin"], status: "active" }],
        }),
      },
    });
    try {
      const me = new URL("/api/v0/me", server.url);
      expect((await fetch(me)).status).toBe(401);
      const socket = ownerTransport(ownerSocket);
      expect((await socket(me, {})).status).toBe(200);
      const link = await ownerLoginUrl(server.url, socket);
      const login = await fetch(link, { redirect: "manual" });
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie.startsWith("factory_owner=")).toBe(true);
      expect((await fetch(me, { headers: { cookie } })).status).toBe(200);
      expect((await fetch(link, { redirect: "manual" })).status).toBe(401);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([401, 403])(
    "shows a remote refusal (%i) even after the stream is live",
    async (status) => {
      const states: WatchState[] = [];
      let probes = 0;
      const cookie = "factory_owner=test-token-session";
      const watch = watchInbox({
        baseUrl: "https://factory.test",
        headers: { cookie },
        onUpdate: () => {},
        onState: (s) => states.push(s),
        onHealth: () => {},
        healthIntervalMs: 10,
        transport: async (url, init) => {
          expect(new Headers(init.headers).get("cookie") === cookie).toBe(true);
          if (url.pathname.endsWith("/health")) return Response.json({});
          if (url.pathname.endsWith("/me"))
            return new Response(null, { status: ++probes === 1 ? 404 : status });
          if (url.pathname.endsWith("/events")) return new Response(new ReadableStream());
          return Response.json([]);
        },
      });
      try {
        const refused = status === 401 ? "auth-required" : "forbidden";
        await until(() => states.includes(refused));
        expect(states).toContain("live");
        expect(connectionLine("remote", refused)).toContain("tailnet");
        expect(states.join(" ").includes(cookie)).toBe(false);
      } finally {
        watch.stop();
      }
    },
  );

  it("recovers from replica_syncing and shows stale lag on a quiet replica", async () => {
    let copying = true;
    const lines: string[] = [];
    const states: WatchState[] = [];
    const watch = watchInbox({
      baseUrl: "http://127.0.0.1:7348",
      minBackoffMs: 5,
      onUpdate: () => {},
      onState: (s) => states.push(s),
      onHealth: (node) => lines.push(connectionLine("replica", "live", node)),
      transport: async (url) => {
        if (url.pathname.endsWith("/health"))
          return Response.json({
            node: { role: "replica", baseline: copying ? "copying" : "complete", lagCommits: 9 },
          });
        if (copying) {
          copying = false;
          return Response.json({ code: "replica_syncing" }, { status: 503 });
        }
        if (url.pathname.endsWith("/events")) return new Response(new ReadableStream());
        return Response.json([]);
      },
    });
    try {
      await until(() => states.includes("live"));
      expect(states).toContain("copying");
      expect(lines[0]).toContain("Copying");
      expect(lines.at(-1)).toContain("9 commits behind");
    } finally {
      watch.stop();
    }
  });
});

it("allows remote HTTP only on loopback and Tailscale hosts", () => {
  const remote = (origin: string) => connectionConfig(["--coordinator-url", origin], ".").origin;
  for (const host of [
    "localhost",
    "127.0.0.1",
    "[::1]",
    "100.64.0.0",
    "100.127.255.255",
    "host.tail.ts.net",
  ])
    expect(remote(`http://${host}`)).toBe(`http://${host}`);
  for (const host of [
    "100.63.255.255",
    "100.128.0.0",
    "example.test",
    "host.ts.net.example.test",
    "100.64.0.1.example.test",
  ])
    expect(() => remote(`http://${host}`)).toThrow();
  expect(remote("https://example.test")).toBe("https://example.test");
});
