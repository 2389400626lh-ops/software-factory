import { PassThrough, Writable } from "node:stream";
import { SandboxError } from "./index.ts";
import type { TransportProcess } from "./transport.ts";

// Vercel's log API delivers UTF-8 strings. Frame bytes inside the VM before
// they pass through its decoder, including output without a trailing newline.
const bridge = `
import base64, os, selectors, signal, subprocess, sys
child = subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
signal.signal(signal.SIGTERM, lambda *_: child.terminate())
sel = selectors.DefaultSelector()
for pipe, tag in [(child.stdout, b"O"), (child.stderr, b"E")]:
    sel.register(pipe, selectors.EVENT_READ, tag)
while sel.get_map():
    for key, _ in sel.select():
        data = os.read(key.fd, 3072)
        if data:
            sys.stdout.buffer.write(key.data + base64.b64encode(data) + b"\\n")
            sys.stdout.buffer.flush()
        else:
            sel.unregister(key.fd)
sys.exit(child.wait())
`;

export type VercelRequest = (
  path: string,
  method?: string,
  body?: unknown,
  signal?: AbortSignal,
) => Promise<Response>;
export const unavailable = () => new SandboxError("unavailable", "Vercel sandbox request failed");
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}
export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]+$/.test(value)) throw unavailable();
  return value;
}

export function vercelProcess(
  request: VercelRequest,
  session: string,
  argv: readonly string[],
): TransportProcess {
  const stdout = new PassThrough(),
    stderr = new PassThrough();
  const controller = new AbortController();
  const path = request(session + "/cmd", "POST", {
    command: "python3",
    args: ["-c", bridge, ...argv],
    attachStdin: true,
  }).then(
    async (res) => session + "/cmd/" + identifier(record(record(await res.json()).command).id),
  );
  let finished = false;
  async function send(body: unknown) {
    const cmd = await path;
    if (!finished) await request(cmd + "/stdin", "POST", body);
  }
  const stdin = new Writable({
    write(chunk: Buffer, _enc, done) {
      (async () => {
        for (let i = 0; i < chunk.length; i += 65536)
          await send({ data: chunk.subarray(i, i + 65536).toString("base64") });
      })().then(
        () => done(),
        () => done(unavailable()),
      );
    },
    final(done) {
      send({ close: true }).then(
        () => done(),
        () => done(unavailable()),
      );
    },
  });
  stdin.on("error", () => controller.abort());
  const exited = (async () => {
    try {
      const cmd = await path;
      const logs = await request(cmd + "/logs", "GET", undefined, controller.signal);
      if (!logs.body) throw unavailable();
      let pending = "",
        frames = "";
      for await (const bytes of logs.body) {
        pending += Buffer.from(bytes).toString("latin1"); // wire payload is ASCII
        let end = pending.indexOf("\n");
        while (end >= 0) {
          const log = JSON.parse(pending.slice(0, end));
          pending = pending.slice(end + 1);
          if (log.stream !== "stdout" || typeof log.data !== "string") throw unavailable();
          frames += log.data;
          let newline = frames.indexOf("\n");
          while (newline >= 0) {
            const frame = frames.slice(0, newline);
            if (!/^[OE][A-Za-z0-9+/]+=*$/u.test(frame)) throw unavailable();
            (frame[0] === "O" ? stdout : stderr).write(Buffer.from(frame.slice(1), "base64"));
            frames = frames.slice(newline + 1);
            newline = frames.indexOf("\n");
          }
          end = pending.indexOf("\n");
        }
        if (pending.length > 16 * 1024 * 1024 || frames.length > 4097) throw unavailable();
      }
      if (pending || frames) throw unavailable();
      const code = record(
        record(await (await request(cmd + "?wait=true")).json()).command,
      ).exitCode;
      return Number.isSafeInteger(code) ? (code as number) : null;
    } catch {
      await path.then((cmd) => request(cmd + "/kill", "POST", { signal: 15 })).catch(() => {});
      return null;
    } finally {
      finished = true;
      stdout.end();
      stderr.end();
    }
  })();
  return {
    stdin,
    stdout,
    stderr,
    exited,
    kill() {
      if (!finished) controller.abort();
    },
  };
}
