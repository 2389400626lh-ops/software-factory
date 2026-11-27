import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listenPrivateUnix } from "../src/private-unix.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function get(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: "/" }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve(body));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("a private Unix listener for factory-net", () => {
  it("listens in the state directory when the socket's path fits", async () => {
    const stateDir = await mkdtemp(join("/tmp", "sf-pu-"));
    dirs.push(stateDir);
    const listener = await listenPrivateUnix((_, res) => res.end("ok"), stateDir);
    const socket = listener.target.slice("unix:".length);
    expect(socket.startsWith(`${stateDir}/fn-`)).toBe(true);
    expect(await get(socket)).toBe("ok");
    await listener.close();
  });

  it("listens under the temp directory when the state directory is too deep for a socket path", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf-pu-"));
    dirs.push(root);
    const stateDir = join(root, "a".repeat(60), "b".repeat(40), ".factory-local");
    await mkdir(stateDir, { recursive: true });
    const listener = await listenPrivateUnix((_, res) => res.end("ok"), stateDir);
    const socket = listener.target.slice("unix:".length);
    expect(socket.startsWith(stateDir)).toBe(false);
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(100);
    expect((await stat(join(socket, ".."))).mode & 0o777).toBe(0o700);
    expect((await stat(socket)).mode & 0o777).toBe(0o600);
    expect(await get(socket)).toBe("ok");
    await listener.close();
    await expect(stat(join(socket, ".."))).rejects.toThrow();
  });
});
