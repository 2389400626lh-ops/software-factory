import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { E2BSandboxProvider, e2bCapabilities } from "@agentrail/sandbox/e2b";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const key = "test-token-control";
async function fakeCloud() {
  const boxes = new Map<
    string,
    { metadata: Record<string, string>; root: string; internet: boolean }
  >();
  const snapshots = new Map<string, string>();
  const processes = new Map<number, ChildProcessWithoutNullStreams>();
  const nonce = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.headers["x-fixture-nonce"] !== nonce) {
      res.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    const json = (value: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    const route = req.url?.split("?")[0];
    if (req.headers["x-fixture-host"] === "api.e2b.app") {
      if (req.headers["x-api-key"] !== key) {
        res.writeHead(403).end();
        return;
      }
      if (route === "/v2/sandboxes" && req.method === "POST") {
        const body = JSON.parse(data.toString());
        const sandboxID = randomUUID();
        const root = "/tmp/sf-p3-26a-" + sandboxID;
        const snapshot = snapshots.get(body.templateID);
        if (snapshot) await cp(snapshot, root, { recursive: true });
        boxes.set(sandboxID, {
          root,
          metadata: body.metadata,
          internet: body.allow_internet_access,
        });
        json({ sandboxID, domain: "example.invalid", envdAccessToken: "test-token-envd" });
        return;
      }
      if (req.method === "POST" && route?.endsWith("/snapshots")) {
        const box = boxes.get(route.split("/")[2] ?? "");
        if (!box || JSON.parse(data.toString()).memory !== false) {
          res.writeHead(400).end();
          return;
        }
        const snapshotID = randomUUID(),
          path = "/tmp/sf-p3-26a-snap-" + snapshotID;
        await cp(box.root, path, { recursive: true });
        snapshots.set(snapshotID, path);
        json({ snapshotID });
        return;
      }
      if (req.method === "POST" && route?.endsWith("/timeout")) {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        json(
          [...boxes].map(([sandboxID, box]) => ({
            sandboxID,
            state: "running",
            metadata: box.metadata,
          })),
        );
        return;
      }
      const id = route?.split("/")[2] ?? "";
      const box = boxes.get(id);
      if (box?.root) await rm(box.root, { force: true, recursive: true });
      res.writeHead(boxes.delete(id) ? 204 : 404).end();
      return;
    }
    const id = String(req.headers["x-fixture-host"]).match(/^49983-(.+)\.example\.invalid$/)?.[1];
    const box = boxes.get(id ?? "");
    if (!box || req.headers["x-api-key"] || req.headers["x-access-token"] !== "test-token-envd") {
      res.writeHead(403).end();
      return;
    }
    if (route === "/process.Process/Start") {
      if (data.readUInt32BE(1) !== data.length - 5 || data[0] !== 0) {
        res.writeHead(400).end();
        return;
      }
      const { process: command } = JSON.parse(data.toString("utf8", 5));
      command.args = command.args.map((arg: string) =>
        arg === "/home/user/agentrail-workspace" ? box.root : arg,
      );
      const child = spawn(command.cmd, command.args, {
        env: { PATH: process.env.PATH },
        stdio: "pipe",
      });
      const pid = child.pid ?? 0;
      processes.set(pid, child);
      child.stdin.on("error", () => {});
      res.setHeader("Content-Type", "application/connect+json");
      function frame(value: unknown, flags = 0) {
        const payload = Buffer.from(JSON.stringify(value));
        const head = Buffer.alloc(5);
        head[0] = flags;
        head.writeUInt32BE(payload.length, 1);
        res.write(Buffer.concat([head, payload]));
      }
      frame({ event: { start: { pid } } });
      for (const channel of ["stdout", "stderr"] as const)
        child[channel].on("data", (b: Buffer) =>
          frame({ event: { data: { [channel]: b.toString("base64") } } }),
        );
      child.on("close", (code) => {
        processes.delete(pid);
        frame({ event: { end: { exitCode: code ?? 137 } } });
        frame({}, 2);
        res.end();
      });
      return;
    }
    const payload = JSON.parse(data.toString());
    const child = processes.get(payload.process.pid);
    if (!child) {
      res.writeHead(404).end();
      return;
    }
    if (route === "/process.Process/SendInput")
      child.stdin.write(Buffer.from(payload.input.stdin, "base64"));
    else if (route === "/process.Process/CloseStdin") child.stdin.end();
    else if (route === "/process.Process/SendSignal") child.kill("SIGKILL");
    else {
      res.writeHead(404).end();
      return;
    }
    json({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const provider = new E2BSandboxProvider({
    apiKey: key,
    fetch: (url, init) => {
      const dest = new URL(url);
      const headers = new Headers(init.headers);
      headers.set("x-fixture-host", dest.host);
      headers.set("x-fixture-nonce", nonce);
      return fetch(
        "http://127.0.0.1:" + (server.address() as AddressInfo).port + dest.pathname + dest.search,
        { ...init, headers },
      );
    },
  });
  return {
    boxes,
    provider,
    async close() {
      for (const proc of processes.values()) proc.kill("SIGKILL");
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const path of snapshots.values()) await rm(path, { force: true, recursive: true });
      for (const box of boxes.values())
        if (box.root) await rm(box.root, { force: true, recursive: true });
    },
  };
}

let cloud: Awaited<ReturnType<typeof fakeCloud>>;
beforeEach(async () => {
  cloud = await fakeCloud();
});
afterEach(async () => {
  await cloud.close();
});
sandboxConformance({ describe, it }, "E2B envd HTTP", () => cloud.provider, {
  capabilities: e2bCapabilities,
  capabilityChecks: {
    snapshots: {
      async verify(box, provider) {
        await box.files.write("marker", Buffer.from("original"));
        if (!box.snapshot) throw new Error("missing snapshot");
        const snapshot = await box.snapshot();
        await box.files.write("marker", Buffer.from("changed"));
        const fresh = await provider.create({ ttlMs: 30000, snapshot });
        try {
          expect(Buffer.from(await fresh.files.read("marker")).toString()).toBe("original");
        } finally {
          await fresh.destroy();
        }
      },
    },
    egressControl: {
      spec: { network: { mode: "deny-all" } },
      async verify(box) {
        expect(cloud.boxes.get(box.id)?.internet).toBe(false);
      },
    },
    exposedPorts: {
      spec: { ports: [8080] },
      async verify(box) {
        expect((await box.expose(8080)).host).toBe("8080-" + box.id + ".example.invalid");
        await expect(box.expose(8081)).rejects.toThrow();
      },
    },
  },
});
it("rejects control credentials in both environment paths", async () => {
  await expect(cloud.provider.create({ ttlMs: 2000, env: { TOKEN: key } })).rejects.toThrow(
    "credential",
  );
  const box = await cloud.provider.create({ ttlMs: 2000 });
  try {
    await expect(box.exec(["true"], { env: { E2B_API_KEY: key } })).rejects.toThrow("credential");
  } finally {
    await box.destroy();
  }
});

it("sanitizes control-plane failures even when the transport includes the key in its error", async () => {
  const provider = new E2BSandboxProvider({
    apiKey: key,
    fetch: async () => {
      throw new Error(key);
    },
  });
  await expect(provider.create({ ttlMs: 1000 })).rejects.toThrow(
    /^E2B sandbox lifecycle request failed$/,
  );
  await expect(provider.list()).rejects.toThrow(/^E2B sandbox listing failed$/);
});
