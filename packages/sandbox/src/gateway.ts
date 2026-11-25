import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { SandboxError, type SandboxSpec } from "./index.ts";
import { capture } from "./transport.ts";

type Binding = NonNullable<SandboxSpec["secretBindings"]>[number];
export type ResolveSandboxSecret = (binding: Binding) => Promise<string | undefined>;

export const gatewaySocketDir = "/run/factory-egress";
const docker = (args: readonly string[]) => capture({ command: "docker", args });

// Prevent the Docker client's proxy configuration (possibly authenticated) from
// injecting environment variables into either side of the boundary.
export const emptyProxyEnvironment = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "FTP_PROXY",
  "NO_PROXY",
].flatMap((key) => ["--env", `${key}=`, "--env", `${key.toLowerCase()}=`]);

type Route = { host: string; port: number; token?: string };

export async function gatewayRoutes(spec: SandboxSpec, resolve?: ResolveSandboxSecret) {
  const bindings = spec.secretBindings ?? [];
  if (spec.network?.mode !== "allowlist") {
    if (bindings.length)
      throw new SandboxError("invalid", "Secret bindings require allowlist egress");
    return [];
  }
  const routes = new Map<string, Route>();
  const ports = new Set<number>();
  for (const host of new Set(spec.network.allow)) {
    const match = /^(?:host\.docker\.internal|127\.0\.0\.1):([1-9]\d{0,4})$/.exec(host);
    const port = Number(match?.[1]);
    if (!match || match[0] !== host || port > 65535) {
      throw new SandboxError(
        "unsupported",
        "Docker egress requires an exact host proxy address and port",
      );
    }
    if (ports.has(port)) throw new SandboxError("invalid", "Ambiguous gateway port");
    ports.add(port);
    routes.set(host, { host, port });
  }
  for (const binding of bindings) {
    const route = routes.get(binding.host);
    if (!resolve || !route || route.token !== undefined || !binding.name) {
      throw new SandboxError("invalid", "Expected one binding per allowlisted authority");
    }
    // Resolver errors can contain their inputs, including secret-store responses.
    let token: string | undefined;
    try {
      token = await resolve(binding);
    } catch {
      throw new SandboxError("unavailable", "Could not resolve gateway binding");
    }
    if (!token || token.length > 8192 || /[^!-~]/.test(token)) {
      throw new SandboxError("unavailable", "Missing or invalid gateway binding");
    }
    route.token = token;
  }
  return [...routes.values()];
}

// Docker start receives the config on stdin without a TTY. Its attached CLI lives
// with the gateway. The container's TTL and owner label also work if the worker dies.
async function startConfigured(name: string, config: object) {
  const child = spawn("docker", ["start", "--attach", "--interactive", name], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ["pipe", "pipe", "ignore"],
  });
  await new Promise<void>((resolve, reject) => {
    const fail = () => reject(new SandboxError("unavailable", "Gateway did not become ready"));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new SandboxError("timeout", "Gateway readiness timed out"));
    }, 60_000);
    let output = "";
    child.once("error", () => {
      clearTimeout(timer);
      fail();
    });
    child.once("close", () => {
      clearTimeout(timer);
      fail();
    });
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-64);
      if (output === "ready\n") {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stdin.end(JSON.stringify(config));
  });
}

export async function prepareGateway(
  name: string,
  image: string,
  labels: string[],
  routes: Route[],
  ttlSeconds: number,
) {
  if (!image || image.startsWith("-")) throw new SandboxError("invalid", "Invalid gateway image");
  await docker(["volume", "create", ...labels, name]);
  const desktop = process.platform === "darwin";
  await docker([
    "create",
    "--interactive",
    "--rm",
    "--pull=never",
    "--name",
    name,
    ...labels,
    ...emptyProxyEnvironment,
    "--network",
    desktop ? "bridge" : "host",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--pids-limit=64",
    "--memory=64m",
    "--ulimit",
    "core=0",
    "--mount",
    `type=volume,src=${name},dst=${gatewaySocketDir}`,
    image,
    "gateway",
  ]);
  return () =>
    startConfigured(name, {
      upstreamHost: desktop ? "host.docker.internal" : "127.0.0.1",
      ttlSeconds,
      routes: routes.map(({ host, token }) => ({ host, token })),
    });
}

export async function removeGatewayVolume(name: string) {
  // Docker may still hold a volume while finishing an auto-remove container.
  for (let attempt = 0; ; attempt++) {
    try {
      await docker(["volume", "rm", "--force", name]);
      return;
    } catch (error) {
      if ((error instanceof SandboxError && error.code === "timeout") || attempt >= 60) throw error;
      await delay(250);
    }
  }
}

// A byte relay inside the sandbox lets ordinary HTTP clients reach the sockets.
// The entire relay (including its arguments) is untrusted by the gateway.
export const gatewayRelay = `
import asyncio, pathlib, sys

async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()
    writer.write_eof()

async def relay(client, reply):
    upstream = None
    try:
        port = reply.get_extra_info("sockname")[1]
        response, upstream = await asyncio.open_unix_connection(f"${gatewaySocketDir}/{port}.sock")
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(copy(client, upstream))
            tasks.create_task(copy(response, reply))
    except (OSError, ExceptionGroup):
        pass
    finally:
        if upstream:
            upstream.close()
        reply.close()

async def main():
    ttl, ready, *ports = sys.argv[1:]
    servers = [await asyncio.start_server(relay, "127.0.0.1", int(port)) for port in ports]
    pathlib.Path(ready).touch()
    # Provisioning starts the gateway after the workload image is ready. A lost
    # worker also leaves a bounded lease if it dies before activating the gateway.
    async with asyncio.timeout(120):
        while not all(pathlib.Path(f"${gatewaySocketDir}/{port}.sock").is_socket() for port in ports):
            await asyncio.sleep(0.05)
    await asyncio.sleep(int(ttl))
    for server in servers:
        server.close()

asyncio.run(main())
`;
