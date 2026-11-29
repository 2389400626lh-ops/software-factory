// Synthetic. A fake Slack for tests: a Socket Mode WebSocket server and the Web API methods the
// app calls, both on 127.0.0.1. Written from Slack's public documentation, read 2026-11-27:
// https://docs.slack.dev/apis/events-api/using-socket-mode/ (hello, envelopes, acknowledgements,
// disconnect reasons) and https://docs.slack.dev/reference/methods/apps.connections.open.
// The WebSocket server is a minimal RFC 6455 implementation over node:net (text frames, close,
// ping), so the client under test uses the runtime's real global WebSocket. It never calls Slack.
import { createHash } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { type AddressInfo, createServer, type Socket } from "node:net";

export const APP_TOKEN = "test-token-xapp-1";
export const BOT_TOKEN = "test-token-xoxb-1";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export type FakeConnection = {
  id: number;
  path: string;
  /** JSON messages received from the client, in order. */
  received: Record<string, unknown>[];
  send(message: unknown): void;
  /** A clean close: a close frame, then the TCP end. */
  close(code?: number): void;
  /** A dropped socket: the TCP connection is destroyed without a close frame. */
  drop(): void;
  closed: boolean;
};

function frame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = 0x80 | opcode;
            h[1] = 127;
            h.writeBigUInt64BE(BigInt(length), 2);
            return h;
          })();
  return Buffer.concat([header, payload]);
}

export async function fakeSocketModeServer(options: { hello?: boolean } = {}) {
  const connections: FakeConnection[] = [];
  const listeners: ((c: FakeConnection) => void)[] = [];
  let next = 0;

  function accept(socket: Socket) {
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let fragments: Buffer[] = [];
    let sentClose = false;
    const connection: FakeConnection = {
      id: ++next,
      path: "",
      received: [],
      closed: false,
      send(message) {
        if (connection.closed) return;
        socket.write(frame(1, Buffer.from(JSON.stringify(message))));
      },
      close(code = 1000) {
        if (connection.closed || sentClose) return;
        sentClose = true;
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code);
        socket.write(frame(8, payload));
        setTimeout(() => socket.end(), 50);
      },
      drop() {
        connection.closed = true;
        socket.destroy();
      },
    };
    socket.on("close", () => {
      connection.closed = true;
    });
    socket.on("error", () => {
      connection.closed = true;
    });
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString("latin1").split("\r\n");
        buffer = buffer.subarray(end + 4);
        connection.path = head[0]?.split(" ")[1] ?? "";
        const key = head
          .slice(1)
          .map((line) => line.split(/:\s*/))
          .find(([name]) => name?.toLowerCase() === "sec-websocket-key")?.[1];
        if (!key) {
          socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
          return;
        }
        const accept = createHash("sha1").update(`${key}${GUID}`).digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        upgraded = true;
        connections.push(connection);
        if (options.hello !== false)
          connection.send({
            type: "hello",
            num_connections: connections.filter((c) => !c.closed).length,
            debug_info: { host: "applink-test", approximate_connection_time: 18060 },
            connection_info: { app_id: "ATEST01" },
          });
        for (const listener of listeners) listener(connection);
      }
      // Client frames are masked (RFC 6455 §5.3).
      while (buffer.length >= 2) {
        const b0 = buffer[0] ?? 0;
        const b1 = buffer[1] ?? 0;
        let length = b1 & 127;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const masked = (b1 & 128) !== 0;
        const total = offset + (masked ? 4 : 0) + length;
        if (buffer.length < total) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
        const payload = Buffer.from(buffer.subarray(total - length, total));
        if (mask)
          for (let i = 0; i < payload.length; i++)
            payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
        buffer = buffer.subarray(total);
        const opcode = b0 & 15;
        const fin = (b0 & 128) !== 0;
        if (opcode === 8) {
          if (!sentClose) {
            sentClose = true;
            socket.write(frame(8, payload.subarray(0, 2)));
          }
          socket.end();
          return;
        }
        if (opcode === 9) {
          socket.write(frame(10, payload));
          continue;
        }
        if (opcode === 1 || opcode === 0) {
          fragments.push(payload);
          if (!fin) continue;
          const text = Buffer.concat(fragments).toString("utf8");
          fragments = [];
          connection.received.push(JSON.parse(text));
        }
      }
    });
  }

  const server = createServer(accept);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  let ticket = 0;
  return {
    connections,
    /** A fresh URL, as `apps.connections.open` hands out. */
    url: () => `ws://127.0.0.1:${port}/link/?ticket=test-ticket-${++ticket}`,
    onConnection(listener: (c: FakeConnection) => void) {
      listeners.push(listener);
    },
    live: () => connections.filter((c) => !c.closed),
    async close() {
      for (const c of connections) c.drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type WebApiCall = { method: string; authorization: string | undefined; body: unknown };

/** The Web API methods the app calls. `responses` queues answers per method; default `ok`. */
export async function fakeWebApi(socketUrl: () => string) {
  const calls: WebApiCall[] = [];
  const queued = new Map<
    string,
    { status: number; body: unknown; headers?: Record<string, string> }[]
  >();
  let ts = 0;
  const read = (request: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let text = "";
      request.on("data", (chunk) => {
        text += chunk;
      });
      request.on("end", () => resolve(text));
    });
  const server = createHttpServer(async (request, response) => {
    const method = (request.url ?? "").replace(/^\/api\//, "");
    const text = await read(request);
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    calls.push({ method, authorization: request.headers.authorization, body });
    const answer = queued.get(method)?.shift();
    const reply = (status: number, json: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(json));
    };
    if (answer) return reply(answer.status, answer.body, answer.headers);
    const expected = method === "apps.connections.open" ? APP_TOKEN : BOT_TOKEN;
    if (request.headers.authorization !== `Bearer ${expected}`)
      return reply(200, { ok: false, error: "invalid_auth" });
    if (method === "apps.connections.open") return reply(200, { ok: true, url: socketUrl() });
    if (method === "conversations.open") {
      const user = (body as { users?: string })?.users;
      return reply(200, { ok: true, channel: { id: `D${user}` } });
    }
    if (method === "chat.postMessage") {
      const channel = (body as { channel?: string })?.channel;
      return reply(200, { ok: true, channel, ts: `1795600000.${String(++ts).padStart(6, "0")}` });
    }
    return reply(200, { ok: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/`,
    calls,
    callsTo: (method: string) => calls.filter((c) => c.method === method),
    queue(method: string, status: number, body: unknown, headers?: Record<string, string>) {
      const list = queued.get(method) ?? [];
      list.push({ status, body, ...(headers ? { headers } : {}) });
      queued.set(method, list);
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A clock whose timers run only when the test advances it. */
export function fakeClock(start = Date.parse("2026-11-27T09:00:00Z")) {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => now,
    setTimeout(callback: () => void, ms: number) {
      const id = ++nextId;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
    /** Pending timers' delays from now, in order. */
    pending: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b),
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

/** Polls with real time until `check` holds. */
export async function until(check: () => boolean, what = "condition", timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A promise the test resolves. */
export function gate<T = void>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
