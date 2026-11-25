import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createGitProxyClient } from "../src/index.ts";

const moduleDir = fileURLToPath(new URL("../../../go/factory-net/", import.meta.url));
const installed = process.env.FACTORY_NET_BIN ?? join(moduleDir, "bin", "factory-net");
const hasGo = existsSync(installed) || spawnSync("go", ["version"]).status === 0;
if (!hasGo)
  console.warn("[packages/net] skipping git proxy binary test: Go and factory-net are unavailable");

(hasGo ? it : it.skip)(
  "runs a git session through the standalone factory-net binary",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "fng-"));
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
        {
          stdio: ["pipe", "ignore", "pipe"],
        },
      );
      let logs = "";
      child.stderr.on("data", (chunk) => {
        logs += chunk.toString();
      });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      let authorization = "";
      const upstream = createServer((req, res) => {
        authorization = req.headers.authorization ?? "";
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
        res.end("0000");
      });
      try {
        await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
        const addr = upstream.address();
        if (!addr || typeof addr === "string") throw new Error("missing upstream port");
        const deadline = Date.now() + 30_000;
        while (!existsSync(socketPath) && child.exitCode === null && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, 25));
        const client = createGitProxyClient({ socketPath });
        const expiresAt = Date.now() + 60_000;
        const req = {
          runId: "run-binary",
          stage: { id: "implement", attempt: 1 },
          repo: "owner/project",
          upstream: `http://127.0.0.1:${addr.port}/owner/project.git`,
          pushRefs: [],
          reach: "loopback" as const,
          expiresAt,
          credential: async () => ({
            ok: true as const,
            value: { token: "test-token-binary", expiresAt },
          }),
        };
        const invalid = await client.open({ ...req, pushRefs: ["refs/heads/main"] });
        expect(!invalid.ok && invalid.error.code).toBe("bad_request");
        const session = await client.open(req);
        if (!session.ok) throw new Error(session.error.message);
        const { id, remoteUrl } = session.value;
        const url = `${remoteUrl}/info/refs?service=git-upload-pack`;
        const res = await fetch(url, { headers: { authorization: "Bearer test-token-override" } });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("0000");
        expect(
          authorization ===
            `Basic ${Buffer.from("x-access-token:test-token-binary").toString("base64")}`,
        ).toBe(true);
        expect(await client.pushes(id)).toEqual({ ok: true, value: [] });
        await client.close(id);
        expect((await fetch(url)).status).toBe(404);
        expect(
          logs.includes("test-token") || logs.includes(remoteUrl.split("/").at(-1) ?? remoteUrl),
        ).toBe(false);
        // Losing the supervisor closes its pipe even when it cannot run cleanup.
        child.stdin.end();
        const exit = await Promise.race([
          exited,
          new Promise((resolve) => setTimeout(() => resolve("still running"), 3000).unref()),
        ]);
        expect(exit).toBe(0);
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (child.exitCode === null) child.kill("SIGTERM");
        await exited;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  600_000,
);
