import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { VercelSandboxProvider, vercelCapabilities } from "@agentrail/sandbox/vercel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const account = { token: "test-token-vercel", teamId: "test-team", projectId: "test-project" };
async function fixture() {
  const nonce = randomUUID();
  const directory = await mkdtemp("/tmp/sf-p3-32-");
  let serverClock = 0;
  const boxes = new Map<
    string,
    {
      root: string;
      tags: Record<string, string>;
      status: string;
      policy: unknown;
      timeout: number;
      deadline: number;
    }
  >();
  const snapshots = new Map<string, string>();
  const commands = new Map<string, ReturnType<typeof start>>();
  function start(command: string, args: string[], root: string) {
    const child = spawn(
      command,
      args.map((a) => (a === "/vercel/sandbox/agentrail-workspace" ? root : a)),
      { env: { PATH: process.env.PATH }, stdio: "pipe" },
    );
    child.stdin.on("error", () => {});
    const logs = child.stdout;
    const exit = new Promise<number | null>((resolve) => child.once("close", resolve));
    return { child, logs, exit };
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/");
    const json = (value: unknown) => res.end(JSON.stringify(value));
    if (
      req.headers["x-fixture-nonce"] !== nonce ||
      req.headers.authorization !== "Bearer " + account.token ||
      url.searchParams.get("teamId") !== account.teamId
    ) {
      res.writeHead(403).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      if (url.pathname === "/v3/sandboxes" && req.method === "POST") {
        if (body.projectId !== account.projectId || body.persistent !== false) throw Error();
        const root = join(directory, randomUUID());
        if (body.source)
          await cp(snapshots.get(body.source.snapshotId) ?? "", root, { recursive: true });
        boxes.set(body.name, {
          root,
          tags: body.tags,
          status: "running",
          policy: body.networkPolicy,
          timeout: body.timeout,
          deadline: serverClock + body.timeout,
        });
        json({
          sandbox: { name: body.name },
          session: { id: body.name },
          routes: (body.ports ?? []).map((port: number) => ({
            port,
            url: "https://preview.example.invalid",
          })),
        });
        return;
      }
      if (url.pathname === "/v2/sandboxes" && req.method === "GET") {
        json({
          sandboxes: Array.from(boxes, ([name, row]) => ({
            name,
            status: row.status,
            tags: row.tags,
          })),
          pagination: { next: null },
        });
        return;
      }
      const name = String(parts[3] === "sessions" ? parts[4] : parts[3]);
      const box = boxes.get(name);
      if (!box) {
        res.writeHead(404).end();
        return;
      }
      if (parts.length === 4 && req.method === "DELETE") {
        boxes.delete(name);
        json({});
        return;
      }
      if (parts[5] === "stop") {
        box.status = "stopped";
        json({});
        return;
      }
      if (parts[5] === "snapshot") {
        box.status = "stopped";
        const id = randomUUID();
        const dest = join(directory, id);
        await cp(box.root, dest, { recursive: true });
        snapshots.set(id, dest);
        json({ snapshot: { id } });
        return;
      }
      if (parts[5] !== "cmd" || box.status !== "running") throw Error();
      if (!parts[6]) {
        if (!body.attachStdin) throw Error();
        const id = randomUUID();
        commands.set(id, start(body.command, body.args, box.root));
        json({ command: { id } });
        return;
      }
      const proc = commands.get(parts[6]);
      if (!proc) throw Error();
      switch (parts[7]) {
        case "logs":
          res.setHeader("content-type", "application/x-ndjson");
          for await (const chunk of proc.logs)
            res.write(JSON.stringify({ stream: "stdout", data: chunk.toString() }) + "\n");
          res.end();
          return;
        case "stdin":
          if (body.data) proc.child.stdin.write(Buffer.from(body.data, "base64"));
          if (body.close) proc.child.stdin.end();
          json({});
          return;
        case "kill":
          proc.child.kill("SIGTERM");
          json({});
          return;
        default:
          json({ command: { exitCode: await proc.exit } });
      }
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const provider = new VercelSandboxProvider({
    ...account,
    fetch: (url, init) => {
      const target = new URL(url);
      expect(target.origin).toBe("https://api.vercel.com");
      expect(init.redirect).toBe("error");
      return fetch(
        "http://127.0.0.1:" +
          (server.address() as AddressInfo).port +
          target.pathname +
          target.search,
        { ...init, headers: { ...init.headers, "x-fixture-nonce": nonce } },
      );
    },
  });
  return {
    provider,
    boxes,
    advance(ms: number) {
      serverClock += ms;
      for (const [id, box] of boxes) if (box.deadline <= serverClock) boxes.delete(id);
    },
    async close() {
      for (const p of commands.values()) if (p.child.exitCode === null) p.child.kill("SIGTERM");
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
let cloud: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  cloud = await fixture();
});
afterEach(async () => {
  await cloud.close();
});
sandboxConformance({ describe, it }, "Vercel sandbox HTTP", () => cloud.provider, {
  capabilities: vercelCapabilities,
  capabilityChecks: {
    egressControl: {
      async verify(box) {
        expect(cloud.boxes.get(box.id)?.policy).toEqual({ mode: "deny-all" });
        expect(cloud.boxes.get(box.id)?.timeout).toBe(120000);
      },
    },
    exposedPorts: {
      spec: { ports: [8080] },
      async verify(box) {
        expect((await box.expose(8080)).hostname).toBe("preview.example.invalid");
        await expect(box.expose(8081)).rejects.toThrow();
      },
    },
    snapshots: {
      async verify(box, provider) {
        await box.files.write("file", Buffer.from("original"));
        if (!box.snapshot) throw Error();
        const fresh = await provider.create({ ttlMs: 20000, snapshot: await box.snapshot() });
        try {
          expect(Buffer.from(await fresh.files.read("file")).toString()).toBe("original");
        } finally {
          await fresh.destroy();
        }
      },
    },
  },
});
it("redacts transport and credential errors", async () => {
  const provider = new VercelSandboxProvider({
    ...account,
    fetch: async () => {
      throw Error(account.token);
    },
  });
  await expect(provider.create({ ttlMs: 500 })).rejects.toThrow(/^Vercel sandbox request failed$/);
  await expect(provider.create({ ttlMs: 500, env: { A: account.token } })).rejects.toThrow(
    /^Environment contains a control credential$/,
  );
});

it("expires at the provider deadline independently of the client's timer", async () => {
  const box = await cloud.provider.create({ ttlMs: 30000 });
  try {
    cloud.advance(29999);
    expect(await cloud.provider.list()).toHaveLength(1);
    cloud.advance(1);
    expect(await cloud.provider.list()).toHaveLength(0);
    await expect(box.files.read("file")).rejects.toThrow();
  } finally {
    await box.destroy();
  }
});
it("rejects tenant endpoint configuration before transport", () => {
  const options = { ...account, baseUrl: "https://example.invalid" };
  expect(() => new VercelSandboxProvider(options)).toThrow("configuration");
});
