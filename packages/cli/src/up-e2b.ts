import { createConnection, type Socket } from "node:net";
import type { Sandbox, SandboxProcess } from "@agentrail/sandbox";
import { E2BSandboxProvider } from "@agentrail/sandbox/e2b";
import type { AgentSandboxes } from "./up-sandboxes.ts";

/** The VM has no Internet route. Its only upstreams are these loopback ports
 * over an envd process stream. The host validates each destination independently. */
const bridge = `
import asyncio, base64, itertools, json, sys
async def main():
    sockets = {}
    serial = itertools.count(1)
    def send(frame):
        print(json.dumps(frame),flush=True)
    async def accept(reader,writer):
        if len(sockets)>=32:
            writer.close()
            return
        key=next(serial)
        sockets[key]=writer
        send(["open",key,writer.get_extra_info("sockname")[1]])
        try:
            while chunk:=await reader.read(16384):
                send(["data",key,base64.b64encode(chunk).decode("ascii")])
            send(["end",key])
        except (OSError,ConnectionError):
            send(["close",key])
            writer.close()
            sockets.pop(key,None)
    servers=[await asyncio.start_server(accept,"127.0.0.1",int(p)) for p in sys.argv[1:]]
    send(["ready"])
    reader=asyncio.StreamReader(limit=131072)
    await asyncio.get_running_loop().connect_read_pipe(lambda:asyncio.StreamReaderProtocol(reader),sys.stdin)
    while line:=await reader.readline():
        op,key,*data=json.loads(line)
        writer=sockets.get(key)
        if writer is None: continue
        if op=="data":
            writer.write(base64.b64decode(data[0],validate=True))
            await writer.drain()
        else:
            writer.close()
            sockets.pop(key,None)
asyncio.run(main())
`;
async function openBridge(box: Sandbox, ports: readonly number[], signal: AbortSignal) {
  const proc = await box.exec(["python3", "-u", "-c", bridge, ...ports.map(String)], {
    interactiveStdin: true,
  });
  const sockets = new Map<number, Socket>();
  let writing = Promise.resolve();
  const send = (frame: unknown[]) => {
    writing = writing.then(async () => {
      if (!proc.writeStdin) throw Error("E2B process input unavailable");
      await proc.writeStdin(Buffer.from(JSON.stringify(frame) + "\n"));
    });
    return writing;
  };
  const ready = Promise.withResolvers<void>();
  const abort = () => {
    for (const socket of sockets.values()) socket.destroy();
    void proc.kill("SIGKILL").catch(() => {});
  };
  const receive = async () => {
    let pending = "";
    for await (const bytes of proc.stdout) {
      // The bridge only speaks ASCII. Bound unterminated lines before decoding.
      if (bytes.length > 1024 * 1024) throw Error("invalid E2B relay frame");
      pending += Buffer.from(bytes).toString("ascii");
      for (;;) {
        const nl = pending.indexOf("\n");
        if (nl === -1) break;
        if (nl > 32768) throw Error("oversized E2B relay frame");
        const [op, id, value] = JSON.parse(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        if (op === "ready") {
          ready.resolve();
          continue;
        }
        if (!Number.isSafeInteger(id) || id <= 0) throw Error("invalid relay connection");
        if (op === "open") {
          if (!ports.includes(value) || sockets.size >= 32 || sockets.has(id))
            throw Error("invalid relay destination");
          const socket = createConnection({ host: "127.0.0.1", port: value, allowHalfOpen: true });
          sockets.set(id, socket);
          void (async () => {
            try {
              for await (const chunk of socket) {
                const data = Buffer.from(chunk);
                for (let at = 0; at < data.length; at += 16384)
                  await send(["data", id, data.subarray(at, at + 16384).toString("base64")]);
              }
            } finally {
              sockets.delete(id);
              socket.destroy();
              await send(["close", id]);
            }
          })().catch(() => socket.destroy());
        } else {
          const socket = sockets.get(id);
          if (op === "data" && typeof value === "string" && value.length <= 21848) {
            if (socket)
              await new Promise<void>((resolve, reject) =>
                socket.write(Buffer.from(value, "base64"), (error) =>
                  error ? reject(error) : resolve(),
                ),
              );
          } else if (op === "end") socket?.end();
          else if (op === "close") socket?.destroy();
          else throw Error("invalid relay operation");
        }
      }
      if (pending.length > 32768) throw Error("unterminated E2B relay frame");
    }
  };
  const done = Promise.all([receive(), drainError(proc)]).finally(() => {
    ready.reject(Error("E2B relay closed"));
    abort();
    signal.removeEventListener("abort", abort);
  });
  void done.catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(() => {
    ready.reject(Error("E2B relay startup timed out"));
    abort();
  }, 15000);
  try {
    await ready.promise;
  } finally {
    clearTimeout(timer);
  }
}
async function drainError(proc: SandboxProcess) {
  for await (const _ of proc.stderr) {
    /* The VM's stderr is untrusted. */
  }
}
export function e2bSandboxes(
  apiKey: string,
  forward: (url: string, token: string) => Promise<{ url: string; close(): Promise<void> }>,
): AgentSandboxes {
  const provider = new E2BSandboxProvider({ apiKey });
  return {
    types: ["e2b"],
    async open(context, signal) {
      const proxy = await forward(context.modelProxyUrl, context.runToken);
      const model = new URL(proxy.url);
      let ports: number[] = [];
      return {
        ok: true,
        value: {
          modelProxyUrl: proxy.url,
          egress({ allow }) {
            if (
              allow.length !== 2 ||
              !allow.includes(model.host) ||
              !allow.every((s) => /^127\.0\.0\.1:\d+$/.test(s))
            )
              return {
                ok: false,
                error: {
                  code: "egress_unsupported",
                  message: "E2B requires the model and git proxies on loopback",
                  retryable: false,
                },
              };
            ports = allow.map((s) => Number(s.split(":")[1]));
            if (ports.some((p) => !Number.isInteger(p) || p < 1024 || p > 65535))
              throw Error("invalid E2B proxy port");
            return { ok: true, value: { mode: "deny-all" } };
          },
          sandboxes: {
            e2b: {
              reach: "loopback",
              env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
              provider: {
                id: provider.id,
                capabilities: () => provider.capabilities(),
                list: (labels) => provider.list(labels),
                async create(spec) {
                  if (
                    ports.length !== 2 ||
                    spec.network?.mode !== "deny-all" ||
                    spec.secretBindings?.length
                  )
                    throw Error("invalid E2B agent lane");
                  signal.throwIfAborted();
                  const box = await provider.create(spec);
                  try {
                    await openBridge(box, ports, signal);
                    return box;
                  } catch (error) {
                    await box.destroy();
                    throw error;
                  }
                },
              },
            },
          },
          close: proxy.close,
        },
      };
    },
  };
}
