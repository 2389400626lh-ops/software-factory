// Synthetic private gateway mount and session key, using the Docker launcher from ADR-0006.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { canary, matches } from "../../redteam/test/exit-credentials-canary.ts";

it.skipIf(process.platform === "win32")(
  "passes the gateway session key to Docker by env name and the signing key by read-only mount",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p2-52b-gateway-"));
    const sessionKey = "test-token-gateway-session";
    const signingKey = canary("gateway-signing-key");
    const secrets = new Map([
      ["session key", sessionKey],
      ["signing key", signingKey],
    ]);
    const signingKeyPath = join(dir, "gateway-key.pem");
    try {
      await writeFile(signingKeyPath, signingKey, { mode: 0o600 });
      // A subprocess with a private PATH exercises the real CLI argument construction.
      // The stub records only the fake Docker create call and never invokes Docker.
      await writeFile(
        join(dir, "docker"),
        `#!/bin/sh
case "$1 $2" in
  'network create') printf '%s\n' fake-network ;;
  'network inspect') printf '%s\n' 127.0.0.1 ;;
  'create --pull=never')
    printf '%s\n' "$@" > "$EXIT_GATEWAY_DIR/argv"
    printf '%s' "$SESSION_KEY" > "$EXIT_GATEWAY_DIR/session"
    printf '%s\n' fake-container
    ;;
  'start fake-container'|'rm --force'|'network rm') ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      const entry = new URL("../src/up-mcp-docker.ts", import.meta.url);
      await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { openMcpDockerRuntime } from ${JSON.stringify(entry.href)};
const directory = process.env.EXIT_GATEWAY_DIR;
const runtime = await openMcpDockerRuntime(directory, "sf-p2-52b");
try {
  const id = await runtime.docker.start({
    name: runtime.name, network: runtime.network, image: "fixture-image",
    command: ["-f", "/config.yaml"],
    publish: { host: "127.0.0.1", port: 5432, containerPort: 5432 },
    config: { contents: "fixture-config", target: "/config.yaml", readOnly: true },
    signingKey: { source: directory + "/gateway-key.pem", target: "/gateway-key.pem", readOnly: true },
    env: { SESSION_KEY: process.env.EXIT_GATEWAY_SESSION },
  });
  await runtime.docker.remove(id);
} finally {
  await runtime.close();
}`,
        ],
        {
          env: {
            ...process.env,
            PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
            EXIT_GATEWAY_DIR: dir,
            EXIT_GATEWAY_SESSION: sessionKey,
          },
          timeout: 20_000,
        },
      );
      const args = await readFile(join(dir, "argv"), "utf8");
      expect(matches(args, secrets)).toEqual([]);
      expect(args).toContain("--env\nSESSION_KEY\n");
      expect(args).toContain(`type=bind,src=${signingKeyPath},dst=/gateway-key.pem,readonly`);
      expect(matches(await readFile(join(dir, "session")), secrets)).toEqual(["session key"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
