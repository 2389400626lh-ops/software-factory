import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitProxyClient, createNetClient, listenPrivateUnix } from "../src/index.ts";

// Runs the real factory-net binary with an unreachable control server (no
// Docker, no tailnet), so it exercises the socket API while the node waits
// to log in. The full tailnet path is spikes/net/run.sh.

const bin =
  process.env.FACTORY_NET_BIN ??
  fileURLToPath(new URL("../../../go/factory-net/bin/factory-net", import.meta.url));
const built = existsSync(bin);
if (!built) {
  console.warn(
    `[packages/net] skipping binary tests: ${bin} not found. ` +
      "Build it with `cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net`, " +
      "or set FACTORY_NET_BIN.",
  );
}

function fakeControlEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "TS_AUTHKEY",
    "TS_AUTH_KEY",
    "TS_CLIENT_SECRET",
    "TS_CONTROL_URL",
    "FACTORY_NET_AUTHKEY",
    "FACTORY_NET_CONTROL_URL",
    "FACTORY_NET_OAUTH_CLIENT_SECRET",
  ]) {
    delete env[key];
  }
  return env;
}

(built ? describe : describe.skip)("factory-net binary", () => {
  let dir: string;
  let child: ChildProcess;
  let stderr: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fnb-"));
    stderr = "";
    child = spawn(
      bin,
      [
        "node",
        "--state-dir",
        join(dir, "state"),
        "--hostname",
        "binary-test",
        // Nothing listens here (inside P0-07's port range).
        "--control-url",
        "http://127.0.0.1:58099",
      ],
      { env: fakeControlEnv(), stdio: ["ignore", "ignore", "pipe"] },
    );
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
  });

  afterEach(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function client() {
    const socketPath = join(dir, "state", "factory-net.sock");
    for (let i = 0; i < 100 && !existsSync(socketPath); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!existsSync(socketPath)) throw new Error(`no socket after 5 s; stderr:\n${stderr}`);
    return createNetClient({ socketPath, timeoutMs: 5000 });
  }

  it("serves /status while waiting to join", async () => {
    const c = await client();
    const r = await c.status();
    if (!r.ok) throw new Error(r.error.message);
    expect(["NoState", "NeedsLogin", "Starting"]).toContain(r.value.backendState);
    expect(r.value.controlURL).toBe("http://127.0.0.1:58099");
    expect(r.value.tailscaleVersion).toMatch(/^v1\./);
    expect(r.value.self).toBeUndefined();
    expect(r.value.peers).toEqual([]);
  });

  it("refuses whois and proxy until the node is on the tailnet", async () => {
    const c = await client();
    const w = await c.whois("100.64.0.1:80");
    expect(!w.ok && w.error).toMatchObject({ code: "not_running", status: 503 });
    const bad = await c.whois("not-an-ip");
    expect(!bad.ok && bad.error).toMatchObject({ code: "bad_request", status: 400 });
    const f = await c.fetch("http://worker-1/");
    expect(!f.ok && f.error.code).toBe("not_running");
  });

  it("validates exposures", async () => {
    const c = await client();
    const r = await c.expose({ port: 80, target: "http://example.com" });
    expect(!r.ok && r.error).toMatchObject({ code: "bad_request", status: 400 });
    expect(await c.listExposed()).toEqual({ ok: true, value: [] });
  });

  it("serves Git sessions on the node socket before joining the tailnet", async () => {
    await client();
    const git = createGitProxyClient({ socketPath: join(dir, "state", "factory-net.sock") });
    const expiresAt = Date.now() + 60_000;
    const opened = await git.open({
      runId: "test-run",
      stage: { id: "triage", attempt: 1 },
      repo: "owner/project",
      upstream: "https://example.invalid/owner/project.git",
      pushRefs: [],
      reach: "loopback",
      expiresAt,
      credential: async () => ({ ok: true, value: { token: "test-token-node", expiresAt } }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(await git.pushes(opened.value.id)).toEqual({ ok: true, value: [] });
    await git.close(opened.value.id);
  });

  it("removes its socket on SIGTERM", async () => {
    await client();
    const exited = new Promise<number | null>((r) => child.once("exit", r));
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(existsSync(join(dir, "state", "factory-net.sock"))).toBe(false);
  });
});

(built ? it : it.skip)("shuts down cleanly while probing system LocalAPI", async () => {
  const dir = mkdtempSync("/tmp/fnb-");
  const socket = join(dir, "factory-net.sock");
  const probing = Promise.withResolvers<void>();
  const localAPI = await listenPrivateUnix(() => {
    // Leave the probe pending so SIGTERM arrives while startup is in progress.
    probing.resolve();
  }, dir);
  const child = spawn(
    bin,
    ["node", "--socket", socket, "--tailscaled-socket", localAPI.target.slice("unix:".length)],
    { env: fakeControlEnv(), stdio: "ignore" },
  );
  const exited = once(child, "exit");
  try {
    await Promise.race([
      probing.promise,
      exited.then(() => {
        throw new Error("factory-net exited before probing LocalAPI");
      }),
    ]);
    child.kill("SIGTERM");
    expect(await exited).toEqual([0, null]);
    expect(existsSync(socket)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    await localAPI.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
