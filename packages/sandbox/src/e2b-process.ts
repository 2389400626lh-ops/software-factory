// envd exposes process.Process via Connect's JSON encoding. A streaming message
// has a flag byte and a four-byte big-endian length, independent of HTTP chunks.
import { PassThrough, Writable } from "node:stream";
import { SandboxError } from "./index.ts";
import type { TransportProcess } from "./transport.ts";

export type HttpTransport = (url: string, options: RequestInit) => Promise<Response>;
const unavailable = () => new SandboxError("unavailable", "E2B process transport failed");

function envelope(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function* messages(response: Response) {
  if (!response.ok || !response.body) throw unavailable();
  const reader = response.body.getReader();
  let buffered = Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered = Buffer.concat([buffered, value]);
      while (buffered.length >= 5) {
        const size = buffered.readUInt32BE(1);
        if (size > 16 * 1024 * 1024) throw unavailable();
        if (buffered.length < size + 5) break;
        const flags = buffered[0];
        const frame = JSON.parse(buffered.toString("utf8", 5, size + 5));
        buffered = buffered.subarray(size + 5);
        if (flags === 2 && !frame.error) return;
        if (flags !== 0) throw unavailable();
        yield frame.event;
      }
    }
    throw unavailable();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function envdProcess(
  fetcher: HttpTransport,
  origin: string,
  token: string,
  argv: readonly string[],
): TransportProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveReady!: (pid: number) => void;
  let rejectReady!: (error: unknown) => void;
  const readyPromise = new Promise<number>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void readyPromise.catch(() => {});
  const connection = new AbortController();
  let finished = false;
  const startup = setTimeout(() => connection.abort(), 30000);
  startup.unref();
  async function rpc(method: string, payload: unknown, stream = false) {
    const res = await fetcher(origin + "/process.Process/" + method, {
      method: "POST",
      redirect: "error",
      headers: {
        "X-Access-Token": token,
        Authorization: "Basic " + Buffer.from("user:").toString("base64"),
        "Connect-Protocol-Version": "1",
        "Content-Type": stream ? "application/connect+json" : "application/json",
      },
      body: stream ? envelope(payload) : JSON.stringify(payload),
      signal: stream
        ? connection.signal
        : AbortSignal.any([connection.signal, AbortSignal.timeout(15000)]),
    });
    if (!res.ok && !(method === "CloseStdin" && res.status === 404)) throw unavailable();
    return res;
  }
  async function input(method: string, data?: Buffer) {
    const pid = await readyPromise;
    if (finished) return;
    const res = await rpc(method, {
      process: { pid },
      ...(data ? { input: { stdin: data.toString("base64") } } : {}),
    });
    await res.arrayBuffer();
  }
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      // Unary Connect requests have a size limit. Preserve byte order across
      // requests and complete the write only after envd accepted the last one.
      const data = Buffer.from(chunk);
      const send = async () => {
        for (let at = 0; at < data.length; at += 65536)
          await input("SendInput", data.subarray(at, at + 65536));
      };
      send().then(
        () => cb(),
        () => cb(unavailable()),
      );
    },
    final(cb) {
      input("CloseStdin").then(
        () => cb(),
        () => cb(unavailable()),
      );
    },
  });
  stdin.on("error", () => connection.abort());
  const exited = (async () => {
    let code: number | null = null;
    try {
      const response = await rpc(
        "Start",
        { process: { cmd: argv[0], args: argv.slice(1) }, stdin: true },
        true,
      );
      for await (const event of messages(response)) {
        if (Number.isSafeInteger(event?.start?.pid) && event.start.pid > 0) {
          clearTimeout(startup);
          resolveReady(event.start.pid);
        }
        if (event?.data?.stdout) stdout.write(Buffer.from(event.data.stdout, "base64"));
        if (event?.data?.stderr) stderr.write(Buffer.from(event.data.stderr, "base64"));
        if (event?.end) code = event.end.exitCode ?? 0;
      }
      return code;
    } catch {
      return null;
    } finally {
      clearTimeout(startup);
      finished = true;
      rejectReady(unavailable());
      stdout.end();
      stderr.end();
      connection.abort();
    }
  })();
  return {
    stdout,
    stderr,
    stdin,
    exited,
    kill() {
      if (finished) return;
      void readyPromise
        .then((pid) => rpc("SendSignal", { process: { pid }, signal: 9 }))
        .catch(() => {})
        .finally(() => connection.abort());
      setTimeout(() => connection.abort(), 1000).unref();
    },
  };
}
