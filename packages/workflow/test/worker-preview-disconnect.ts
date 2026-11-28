import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createPreviewPublisher } from "../src/worker-preview.ts";

const app = createServer((_req, res) => res.end("alive")).listen(0, "127.0.0.1");
app.on("upgrade", (_req, socket) => {
  socket.on("error", () => socket.destroy());
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
  );
  const interval = setInterval(() => socket.write("reload"), 1);
  socket.once("close", () => clearInterval(interval));
});
await once(app, "listening");
const address = app.address();
assert(address && typeof address !== "string");

let gate = "";
let entering = Promise.withResolvers<void>();
let authorize = Promise.withResolvers<void>();
const preview = await createPreviewPublisher({
  ports: [7400],
  mode: {
    kind: "tailnet",
    async whois(addr) {
      if (addr !== "ready") {
        entering.resolve();
        await authorize.promise;
      }
      return addr === "refused" ? null : { kind: "tailnet", id: addr, login: addr };
    },
    async expose(_port, socket) {
      gate = socket;
      return { ok: true, value: { url: "http://preview.test:7400" } };
    },
    async unexpose() {},
  },
})({
  port: address.port,
  target: new URL(`http://127.0.0.1:${address.port}`),
  signal: new AbortController().signal,
  alive: () => true,
  viewer: async () => true,
});

async function upgrade(peer: string) {
  const socket = connect(gate);
  socket.on("error", () => socket.destroy());
  await once(socket, "connect");
  socket.write(
    "GET / HTTP/1.1\r\nHost: preview.test:7400\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      `Factory-Net-Remote-Addr: ${peer}\r\n\r\n`,
  );
  return socket;
}

async function checkAlive() {
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      {
        socketPath: gate,
        headers: { host: "preview.test:7400", "factory-net-remote-addr": "ready" },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 200);
}

try {
  for (const peer of ["refused", "admitted"]) {
    entering = Promise.withResolvers<void>();
    authorize = Promise.withResolvers<void>();
    const socket = await upgrade(peer);
    await entering.promise;
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
    authorize.resolve();
    await checkAlive();
  }
  const socket = await upgrade("ready");
  assert.match(String((await once(socket, "data"))[0]), /101 Switching Protocols/);
  socket.destroy();
  await delay(20);
  await checkAlive();
} finally {
  await preview.close();
  app.close();
}
