/**
 * A fake `factory up` owner socket for the `team` and `login` tests: an HTTP server on a Unix
 * socket in a private temporary state directory, answering whatever the test scripts. node:http
 * serves Unix sockets on Node and on Bun alike.
 */
import { chmodSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Seen = { method: string; path: string; headers: Record<string, string>; body: unknown };
export type Answer = { status: number; body?: unknown } | "hang";

export type FakeOwner = {
  stateDir: string;
  socketPath: string;
  seen: Seen[];
  close(): Promise<void>;
};

/** A private (0700) state directory with no socket in it. Short, for macOS's 104-byte limit. */
export function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-own-"));
  chmodSync(dir, 0o700);
  return dir;
}

export async function fakeOwner(
  answer: (seen: Seen) => Answer,
  dir = stateDir(),
): Promise<FakeOwner> {
  const socketPath = join(dir, "owner.sock");
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      const s: Seen = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers,
        body: text === "" ? undefined : JSON.parse(text),
      };
      seen.push(s);
      const a = answer(s);
      if (a === "hang") return;
      const payload = a.body === undefined ? "" : JSON.stringify(a.body);
      res.writeHead(a.status, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);
  return {
    stateDir: dir,
    socketPath,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A state directory whose owner.sock is a socket nothing listens on (factory up was killed). */
export async function staleSocket(): Promise<string> {
  const dir = stateDir();
  const elsewhere = join(dir, "first.sock");
  const owner = await fakeOwner(() => ({ status: 500 }), dir);
  // Move the live socket aside, then close the server: the file at owner.sock stays, unbound.
  renameSync(owner.socketPath, elsewhere);
  await owner.close();
  renameSync(elsewhere, join(dir, "owner.sock"));
  return dir;
}

export function cleanup(dirs: string[]) {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
