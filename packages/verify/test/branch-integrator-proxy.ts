import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createGitProxyClient } from "../../net/src/git-proxy.ts";

const moduleDir = fileURLToPath(new URL("../../../go/factory-net/", import.meta.url));
const installed = process.env.FACTORY_NET_BIN ?? join(moduleDir, "bin", "factory-net");
export const hasFactoryNet = existsSync(installed) || spawnSync("go", ["version"]).status === 0;

export async function withFactoryNetProxy(
  test: (proxy: ReturnType<typeof createGitProxyClient>) => Promise<void>,
) {
  // Keep the socket path short enough for both Darwin and Linux.
  const dir = await mkdtemp(join(tmpdir(), "fng-"));
  try {
    let binary = installed;
    if (!existsSync(binary)) {
      binary = join(dir, "factory-net");
      await promisify(execFile)("go", ["build", "-p", "2", "-o", binary, "./cmd/factory-net"], {
        cwd: moduleDir,
      });
    }
    const socketPath = join(dir, "git.sock");
    const child = spawn(
      binary,
      ["git-proxy", "--exit-on-stdin-close", "--socket", socketPath, "--git-port", "0"],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    const exited = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    try {
      const signal = AbortSignal.timeout(30_000);
      while (!existsSync(socketPath)) {
        const ready = await Promise.race([
          exited.then(() => false),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 25)),
        ]);
        if (!ready || signal.aborted) throw new Error("factory-net did not open its Unix socket");
      }
      await test(createGitProxyClient({ socketPath }));
    } finally {
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(kill);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Serve a local smart HTTP test repository at the owner/repo path expected by factory-net. */
export async function serveIntegrationUpstream(
  path: string,
  remote: string,
  options?: { losePushReply?: boolean },
) {
  let disconnected = false;
  const server = createServer((incoming, outgoing) => {
    const suffix = incoming.url?.slice(path.length);
    if (!incoming.url?.startsWith(`${path}/`) || !suffix) {
      outgoing.writeHead(404).end();
      return;
    }
    if (disconnected) {
      outgoing.writeHead(503).end();
      return;
    }
    const forward = request(`${remote}${suffix}`, {
      method: incoming.method,
      headers: incoming.headers,
    });
    forward.on("error", () => outgoing.destroy());
    forward.on("response", (response) => {
      if (options?.losePushReply && suffix === "/git-receive-pack" && response.statusCode === 200) {
        // The receive-pack answer only completes after the repository has updated its ref.
        response.resume().on("end", () => {
          disconnected = true;
          outgoing.destroy();
        });
        return;
      }
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    incoming.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test upstream has no port");
  return {
    url: `http://127.0.0.1:${address.port}${path}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
