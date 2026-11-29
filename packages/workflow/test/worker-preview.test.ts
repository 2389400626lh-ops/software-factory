import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createLocalProvider } from "../../sandbox/src/local.ts";
import { createPreviewPublisher } from "../src/worker-preview.ts";

async function availablePort() {
  const server = createTcpServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

it("refuses unauthenticated and denied viewers, strips cookies, and interrupts access on lease loss", async () => {
  const app = createServer((req, res) => {
    res.setHeader("set-cookie", ["factory_owner=test-token-app; Path=/", "theme=dark"]);
    res.end(JSON.stringify(req.headers));
  }).listen(0, "127.0.0.1");
  await once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const signal = new AbortController();
  let gate = "";
  let unpublished = 0;
  let allowed = 0;
  let renewal = 0;
  const pending = Promise.withResolvers<void>();
  const pendingAnswer = Promise.withResolvers<boolean>();
  let leaseLive = true;
  let now = 0;
  const publish = createPreviewPublisher({
    now: () => now,
    ports: [await availablePort()],
    mode: {
      kind: "tailnet",
      async whois(addr) {
        if (addr === "tagged") return null;
        return { kind: "tailnet", id: addr, login: addr };
      },
      async expose(_port, socket) {
        gate = socket;
        return { ok: true, value: { url: "http://preview.test:7400" } };
      },
      async unexpose() {
        unpublished++;
      },
    },
  });
  const preview = await publish({
    port: address.port,
    target: new URL(`http://127.0.0.1:${address.port}`),
    signal: signal.signal,
    alive: () => leaseLive && !signal.signal.aborted,
    renewal: () => renewal,
    async viewer(identity) {
      if (identity.id === "pending") {
        pending.resolve();
        return pendingAnswer.promise;
      }
      allowed++;
      return identity.id === "bound";
    },
  });
  const get = (name?: string, host = "preview.test:7400") =>
    new Promise<{ status?: number; headers: object; body: string }>((resolve, reject) => {
      const req = request(
        {
          socketPath: gate,
          headers: {
            host,
            cookie: "factory_owner=test-token-owner; theme=dark",
            "factory-net-other": "private",
            ...(name ? { "factory-net-remote-addr": name } : {}),
          },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () =>
            resolve({
              ...(res.statusCode ? { status: res.statusCode } : {}),
              headers: res.headers,
              body,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  try {
    expect((await get("bound", "wrong.test:7400")).status).toBe(403);
    expect((await get()).status).toBe(403);
    expect((await get("tagged")).status).toBe(403);
    expect((await get("unbound")).status).toBe(403);
    const answer = await get("bound");
    expect(answer).toMatchObject({
      status: 200,
      headers: {
        "set-cookie": ["theme=dark"],
        "content-security-policy": "frame-ancestors 'none'",
      },
    });
    const upstream = JSON.parse(answer.body);
    expect(upstream.cookie).toBe("theme=dark");
    expect(upstream["factory-net-remote-addr"]).toBeUndefined();
    expect(upstream["factory-net-other"]).toBeUndefined();
    expect((await get("bound")).status).toBe(200);
    expect(allowed).toBe(2);
    now += 60_000;
    expect((await get("bound")).status).toBe(200);
    expect(allowed).toBe(3);
    // A delayed pre-renewal admission cannot repopulate the cache or forward this request.
    const delayed = get("pending");
    await pending.promise;
    renewal++;
    pendingAnswer.resolve(true);
    expect((await delayed).status).toBe(403);
    leaseLive = false;
    expect((await get("bound")).status).toBe(403);
    signal.abort();
    await preview.close();
    await expect(get("bound")).rejects.toThrow();
    expect(unpublished).toBe(1);
  } finally {
    await preview.close();
    app.close();
  }
});

it("keeps an admission one heartbeat past the coordinator's last confirmation, then asks again (RT4-02)", async () => {
  const app = createServer((_req, res) => res.end("app")).listen(0, "127.0.0.1");
  await once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  let gate = "";
  let now = 0;
  let leaseLive = true;
  let renewal = 0;
  let removed = "";
  const asked: string[] = [];
  const publish = createPreviewPublisher({
    now: () => now,
    ports: [await availablePort()],
    mode: {
      kind: "tailnet",
      async whois(addr) {
        return { kind: "tailnet", id: addr, login: addr };
      },
      async expose(_port, socket) {
        gate = socket;
        return { ok: true, value: { url: "http://preview.test:7400" } };
      },
      async unexpose() {},
    },
  });
  const signal = new AbortController();
  const preview = await publish({
    port: address.port,
    target: new URL(`http://127.0.0.1:${address.port}`),
    signal: signal.signal,
    heartbeatMs: 1_000,
    renewal: () => renewal,
    // The worker hasn't heard of the lease's end: only the coordinator knows.
    alive: () => true,
    async viewer(identity) {
      asked.push(String(identity.id));
      return leaseLive && identity.id !== "stranger" && identity.id !== removed;
    },
  });
  const get = (name: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          socketPath: gate,
          headers: { host: "preview.test:7400", "factory-net-remote-addr": name },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end();
    });
  try {
    expect(await get("vik")).toBe(200);
    expect(await get("stranger")).toBe(403);
    now = 900;
    // Within the heartbeat: both answers come from the cache.
    expect(await get("vik")).toBe(200);
    expect(await get("stranger")).toBe(403);
    expect(asked).toEqual(["vik", "stranger"]);
    now = 1_200;
    // Another viewer's admission confirms the lease again, and so renews Vik's answer.
    expect(await get("max")).toBe(200);
    now = 2_100;
    expect(await get("vik")).toBe(200);
    expect(asked).toEqual(["vik", "stranger", "max"]);
    removed = "vik";
    renewal++;
    expect(await get("vik")).toBe(403);
    expect(await get("max")).toBe(200);
    // The lease ends at the coordinator. One heartbeat after its last confirmation, the cached
    // admission is not used: the coordinator is asked, and refuses.
    leaseLive = false;
    now = 3_200;
    expect(await get("vik")).toBe(403);
    expect(await get("max")).toBe(403);
    expect(asked).toEqual(["vik", "stranger", "max", "vik", "max", "max"]);
    // The refusal is kept: nothing is asked again within the cache's time.
    now = 30_000;
    expect(await get("vik")).toBe(403);
    expect(asked).toHaveLength(6);
    // The stranger's refusal, too, was kept for its full 60 seconds.
    expect(await get("stranger")).toBe(403);
    expect(asked).toHaveLength(6);
  } finally {
    signal.abort();
    await preview.close();
    app.close();
  }
});

it("carries a WebSocket upgrade and closes an existing connection with its preview", async () => {
  const app = createServer().listen(0, "127.0.0.1");
  app.on("upgrade", (_req, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Set-Cookie: factory_owner=test-token-app\r\n\r\n",
    );
    socket.on("data", (bytes) => socket.write(bytes));
  });
  await once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const publish = createPreviewPublisher({
    mode: { kind: "solo" },
    ports: [await availablePort()],
  });
  const preview = await publish({
    port: address.port,
    target: new URL(`http://127.0.0.1:${address.port}`),
    signal: new AbortController().signal,
    alive: () => true,
    viewer: async () => false,
  });
  try {
    const req = request(preview.url, { headers: { connection: "Upgrade", upgrade: "websocket" } });
    const upgraded = once(req, "upgrade");
    req.end();
    const [res, socket] = await upgraded;
    expect(res.headers["set-cookie"]).toBeUndefined();
    const data = once(socket, "data");
    socket.write("reload");
    expect(String((await data)[0])).toBe("reload");
    const closed = once(socket, "close");
    await preview.close();
    await closed;
  } finally {
    await preview.close();
    app.close();
  }
});

it("rechecks open WebSockets per viewer and refuses a handshake from before renewal", async () => {
  const waiting = Promise.withResolvers<void>();
  const finishHandshake = Promise.withResolvers<void>();
  const app = createServer().listen(0, "127.0.0.1");
  app.on("upgrade", async (req, socket) => {
    if (req.url === "/pending") {
      waiting.resolve();
      await finishHandshake.promise;
    }
    socket.on("error", () => socket.destroy());
    socket.on("end", () => socket.destroy());
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    );
  });
  await once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  let gate = "";
  let generation = 0;
  const checked: string[] = [];
  const publish = createPreviewPublisher({
    ports: [await availablePort()],
    mode: {
      kind: "tailnet",
      async whois(addr) {
        return { kind: "tailnet", id: addr, login: addr };
      },
      async expose(_port, socket) {
        gate = socket;
        return { ok: true, value: { url: "http://preview.test:7400" } };
      },
      async unexpose() {},
    },
  });
  const preview = await publish({
    port: address.port,
    target: new URL(`http://127.0.0.1:${address.port}`),
    signal: new AbortController().signal,
    alive: () => true,
    renewal: () => generation,
    async viewer(identity) {
      checked.push(identity.login);
      return generation === 0 || identity.login === "max";
    },
  });
  function connect(viewer: string, path = "/") {
    const req = request({
      socketPath: gate,
      path,
      headers: {
        host: "preview.test:7400",
        "factory-net-remote-addr": viewer,
        connection: "Upgrade",
        upgrade: "websocket",
      },
    });
    const upgraded = once(req, "upgrade");
    req.end();
    return upgraded;
  }
  try {
    const [, first] = await connect("vik");
    const [, second] = await connect("vik");
    const [, other] = await connect("max");
    const wait = { signal: AbortSignal.timeout(3_000) };
    const closed = Promise.all([once(first, "close", wait), once(second, "close", wait)]);
    const pending = connect("max", "/pending").then(
      () => true,
      () => false,
    );
    await waiting.promise;
    checked.length = 0;
    generation++;
    await preview.renewed?.();
    finishHandshake.resolve();
    await closed;
    expect(await pending).toBe(false);
    expect(checked.sort()).toEqual(["max", "vik"]);
    expect(first.destroyed && second.destroyed).toBe(true);
    expect(other.destroyed).toBe(false);
    other.destroy();
  } finally {
    finishHandshake.resolve();
    await preview.close();
    app.close();
  }
});

it("survives disconnected WebSocket clients during authorization and after upgrade", async () => {
  await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL("./worker-preview-disconnect.ts", import.meta.url))],
    { timeout: 10_000 },
  );
}, 15_000);

it("allows direct sandbox preview targets only in solo mode", async () => {
  const sandbox = await createLocalProvider().create({ ttlMs: 20_000, ports: [3000] });
  let published = false;
  const options = {
    port: 3000,
    target: await sandbox.expose(3000),
    signal: new AbortController().signal,
    alive: () => true,
    viewer: async () => true,
  };
  const ports = [await availablePort()];
  const publish = createPreviewPublisher({
    ports,
    mode: {
      kind: "tailnet",
      async whois() {
        return null;
      },
      async expose() {
        published = true;
        return { ok: true, value: { url: "http://preview.test:7400" } };
      },
      async unexpose() {},
    },
  });
  try {
    const result = await publish(options).then(
      async (handle) => {
        await handle.close();
        return "published";
      },
      () => "refused",
    );
    expect(result).toBe("refused");
    expect(published).toBe(false);
    const solo = await createPreviewPublisher({ ports, mode: { kind: "solo" } })(options);
    await solo.close();
  } finally {
    await sandbox.destroy();
  }
});
