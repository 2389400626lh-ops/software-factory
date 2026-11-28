import { once } from "node:events";
import { createConnection } from "node:net";
import type { Sandbox } from "@agentrail/sandbox";
import { expect } from "vitest";

export async function previewBytes(box: Sandbox, port: number) {
  const proc = await box.exec(
    [
      "python3",
      "-u",
      "-c",
      `
import socket, sys
s = socket.socket()
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen()
print("ready")
conn, _ = s.accept()
conn.sendall(b"preview bytes")
conn.close()
`,
      String(port),
    ],
    { timeoutMs: 20_000 },
  );
  const reader = proc.stdout[Symbol.asyncIterator]();
  expect(Buffer.from((await reader.next()).value ?? []).toString()).toContain("ready");
  const target = await box.expose(port);
  const connection =
    target.protocol === "unix:"
      ? createConnection(decodeURIComponent(target.pathname))
      : createConnection({ host: target.hostname, port: Number(target.port) });
  const [bytes] = await once(connection, "data");
  connection.destroy();
  expect(String(bytes)).toBe("preview bytes");
  expect(await proc.exit).toMatchObject({ code: 0 });
  return target;
}
