import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import {
  type DockerGatewayLaunch,
  GATEWAY_CONFIG_PATH,
  GATEWAY_SIGNING_KEY_PATH,
  PINNED_GATEWAY_IMAGE,
} from "@agentrail/mcp-gateway";
import { expect, it, vi } from "vitest";
import { openMcpDockerRuntime } from "../src/up-mcp-docker.ts";

it("mounts validated CA bundles read-only and removes staging on failure and teardown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p3-f5-ca-"));
  let failStart = false;
  const docker = vi.fn(async (args: string[]) => {
    if (args[0] === "network") return args[1] === "inspect" ? "172.16.0.1" : "net-id";
    if (args[0] === "create") return "container-id";
    if (failStart && args[0] === "start") throw Error("test start failure");
    return "";
  });
  try {
    const runtime = await openMcpDockerRuntime(dir, "sf-p3-f5-ca", undefined, docker);
    const [ca] = rootCertificates;
    if (!ca) throw Error("missing test CA");
    const target = "/run/sf/mcp-ca-issues.pem";
    const launch: DockerGatewayLaunch = {
      name: runtime.name,
      network: runtime.network,
      image: PINNED_GATEWAY_IMAGE,
      command: ["-f", GATEWAY_CONFIG_PATH],
      publish: { host: "127.0.0.1", port: 1234, containerPort: 1234 },
      config: { contents: "fixture", target: GATEWAY_CONFIG_PATH, readOnly: true },
      signingKey: {
        source: join(dir, "signing"),
        target: GATEWAY_SIGNING_KEY_PATH,
        readOnly: true,
      },
      caBundles: [{ contents: ca, target, readOnly: true }],
      env: { SESSION_KEY: "test-token-ca" },
      readOnly: true,
      capDrop: ["ALL"],
      securityOpt: ["no-new-privileges:true"],
    };
    const id = await runtime.docker.start(launch);
    const [stage] = await readdir(dir);
    if (!stage) throw Error("missing gateway staging directory");
    const path = join(dir, stage, "ca-0.pem");
    const create = docker.mock.calls.find(([args]) => args[0] === "create")?.[0] ?? [];
    const volume = create.indexOf("-v");
    expect(create.slice(volume, volume + 2)).toEqual(["-v", `${path}:${target}:ro`]);
    expect(await readFile(path, "utf8")).toBe(ca);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await runtime.docker.remove(id);
    expect(await readdir(dir)).toEqual([]);

    await expect(
      runtime.docker.start({
        ...launch,
        caBundles: [{ contents: "invalid PEM", target, readOnly: true }],
      }),
    ).rejects.toThrow("Invalid MCP CA bundle");
    expect(docker.mock.calls.filter(([args]) => args[0] === "create")).toHaveLength(1);
    expect(await readdir(dir)).toEqual([]);
    docker.mockClear();
    failStart = true;
    await expect(runtime.docker.start(launch)).rejects.toThrow("test start failure");
    expect(docker).toHaveBeenCalledWith(["rm", "--force", "container-id"]);
    expect(await readdir(dir)).toEqual([]);
    await runtime.close?.();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
