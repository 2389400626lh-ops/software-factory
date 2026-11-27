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
        const expiresAt = Date.now() + 2_000;
        const maxExpiresAt = expiresAt + 60_000;
        let credentialCalls = 0;
        const req = {
          id: "gs:run-binary:implement.1",
          runId: "run-binary",
          stage: { id: "implement", attempt: 1 },
          repo: "owner/project",
          upstream: `http://127.0.0.1:${addr.port}/owner/project.git`,
          pushRefs: [],
          reach: "loopback" as const,
          expiresAt,
          maxExpiresAt,
          credential: async () => {
            credentialCalls++;
            return {
              ok: true as const,
              value:
                credentialCalls === 1
                  ? { token: "test-token-binary", expiresAt: expiresAt + 1000 }
                  : { token: "test-token-renewed", expiresAt: maxExpiresAt },
            };
          },
        };
        const invalid = await client.open({ ...req, pushRefs: ["refs/heads/main"] });
        expect(!invalid.ok && invalid.error.code).toBe("bad_request");
        credentialCalls = 0;
        const session = await client.open(req);
        if (!session.ok) throw new Error(session.error.message);
        const { id, remoteUrl } = session.value;
        expect(id).toBe(req.id);
        const url = `${remoteUrl}/info/refs?service=git-upload-pack`;
        const res = await fetch(url, { headers: { authorization: "Bearer test-token-override" } });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("0000");
        expect(
          authorization ===
            `Basic ${Buffer.from("x-access-token:test-token-binary").toString("base64")}`,
        ).toBe(true);
        expect(await client.pushes(id)).toEqual({ ok: true, value: [] });
        const renewedExpiry = expiresAt + 30_000;
        expect(await client.extend(id, renewedExpiry)).toEqual({
          ok: true,
          value: { expiresAt: renewedExpiry },
        });
        expect(await client.extend(id, expiresAt)).toMatchObject({
          ok: false,
          error: { code: "bad_request" },
        });
        expect(await client.extend(id, maxExpiresAt + 1)).toMatchObject({
          ok: false,
          error: { code: "bad_request" },
        });
        expect(await client.freeze(id)).toEqual({ ok: true, value: { frozen: true } });
        const oldSha = "a".repeat(40);
        const newSha = "b".repeat(40);
        const ref = "refs/heads/factory/run-binary/implement";
        const line = `${oldSha} ${newSha} ${ref}\0report-status`;
        const refusal = await fetch(`${remoteUrl}/git-receive-pack`, {
          method: "POST",
          headers: { "content-type": "application/x-git-receive-pack-request" },
          body: `${(line.length + 4).toString(16).padStart(4, "0")}${line}0000PACK`,
        });
        expect(await refusal.text()).toContain("git session is frozen");
        const pushes = await client.pushes(id);
        expect(pushes).toMatchObject({
          ok: true,
          value: [{ ref, oldSha, newSha, accepted: false, reason: "frozen" }],
        });
        // The original credential covered the old session deadline. Extending
        // must restart refresh scheduling and keep the watch past that deadline.
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - Date.now())));
        const refreshed = await fetch(url);
        expect(refreshed.status).toBe(200);
        await refreshed.text();
        expect(
          authorization ===
            `Basic ${Buffer.from("x-access-token:test-token-renewed").toString("base64")}`,
        ).toBe(true);
        const reopened = await client.open(req);
        expect(
          reopened.ok &&
            reopened.value.id === id &&
            reopened.value.remoteUrl === remoteUrl &&
            reopened.value.expiresAt === renewedExpiry,
        ).toBe(true);
        await client.close(id);
        expect((await fetch(url)).status).toBe(404);
        expect(await client.pushes(id)).toEqual(pushes);
        expect(await client.open(req)).toMatchObject({
          ok: false,
          error: { code: "conflict", status: 409 },
        });
        await client.close("gs:unknown");
        const unfrozen = await client.open({
          ...req,
          id: "..",
          stage: { ...req.stage, attempt: 2 },
          expiresAt: renewedExpiry,
        });
        if (!unfrozen.ok) throw new Error(unfrozen.error.message);
        expect(unfrozen.value.id).toBe("..");
        const dotIdFetch = await fetch(
          `${unfrozen.value.remoteUrl}/info/refs?service=git-upload-pack`,
        );
        expect(dotIdFetch.status).toBe(200);
        await dotIdFetch.text();
        await client.close(unfrozen.value.id);
        expect(await client.freeze(unfrozen.value.id)).toEqual({
          ok: true,
          value: { frozen: true },
        });
        expect(await client.pushes(unfrozen.value.id)).toEqual({ ok: true, value: [] });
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
