import { chmod, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { SandboxError } from "./index.ts";
import { capture } from "./transport.ts";

export const previewMount = "/preview";
export const defaultPreviewGatewayImage =
  "node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";

// The Desktop gateway sees the preview volume, with no host or egress-gateway sockets.
const desktopRelay = `
const { createServer, createConnection } = require("node:net");
const { chmodSync } = require("node:fs");
chmodSync("/preview", 0o1777);
const [ttl, ...ports] = process.argv.slice(1);
for (const port of ports) {
  createServer(client => {
    const app = createConnection("/preview/" + port + ".sock");
    client.on("error", () => app.destroy());
    app.on("error", () => client.destroy());
    client.pipe(app).pipe(client);
  }).listen(Number(port), "0.0.0.0");
}
setTimeout(() => process.exit(0), Number(ttl) * 1000);
`;

export type DockerPreview = {
  mount: string;
  expose(port: number): Promise<URL>;
  close(): Promise<void>;
};

export async function prepareDockerPreview(options: {
  name: string;
  ports: readonly number[];
  desktop: boolean;
  seconds: number;
  labels: Record<string, string>;
  gatewayImage?: string;
  remove(name: string, filter: string): Promise<void>;
  removeVolume(name: string): Promise<void>;
}): Promise<DockerPreview> {
  const { name, ports } = options;
  if (!options.desktop) {
    const base = await mkdtemp("/tmp/sf-pv-");
    const writable = join(base, "relay");
    const close = () => rm(base, { recursive: true, force: true });
    try {
      await mkdir(writable);
      await chmod(writable, 0o1777);
      const pinnedPorts = new Map<number, Promise<URL>>();
      return {
        mount: `type=bind,src=${writable},dst=${previewMount}`,
        expose(port) {
          let target = pinnedPorts.get(port);
          if (!target) {
            target = (async () => {
              const pinned = join(base, `${port}.sock`);
              // The worker owns the sticky directory and can move another UID's socket.
              // Validate in the private parent, where the workload cannot swap the inode.
              await rename(join(writable, `${port}.sock`), pinned);
              if (!(await lstat(pinned)).isSocket()) {
                throw new SandboxError("unavailable", "Preview relay did not create a socket");
              }
              return new URL(`unix:${pinned}`);
            })().catch((error) => {
              pinnedPorts.delete(port);
              throw error;
            });
            pinnedPorts.set(port, target);
          }
          return target;
        },
        close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  const docker = (args: readonly string[]) => capture({ command: "docker", args });
  const labels = Object.entries(options.labels).flatMap(([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
  const mount = `type=volume,src=${name},dst=${previewMount},volume-nocopy`;
  const close = async () => {
    await options.remove(name, `name=^/${name}$`);
    await options.removeVolume(name);
  };
  const image = options.gatewayImage ?? defaultPreviewGatewayImage;
  if (!image || image.startsWith("-"))
    throw new SandboxError("invalid", "Invalid preview gateway image");
  try {
    await docker(["volume", "create", ...labels, name]);
    await docker([
      "run",
      "--detach",
      "--pull",
      "never",
      "--rm",
      "--init",
      "--name",
      name,
      ...labels,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user",
      "0:0",
      "--read-only",
      "--mount",
      mount,
      ...ports.flatMap((port) => ["--publish", `127.0.0.1::${port}`]),
      "--entrypoint",
      "node",
      image,
      "-e",
      desktopRelay,
      String(options.seconds),
      ...ports.map(String),
    ]);
    // Wait for initialization of the writable volume before starting the workload relay.
    await docker([
      "exec",
      name,
      "node",
      "-e",
      `
const { statSync } = require("node:fs");
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
  if ((statSync("/preview").mode & 0o7777) === 0o1777) clearInterval(timer);
  else if (Date.now() >= deadline) process.exit(1);
}, 25);`,
    ]);
    return {
      mount,
      async expose(port) {
        const address = (await docker(["port", name, `${port}/tcp`])).toString().trim();
        if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address))
          throw new SandboxError("unavailable", "Preview gateway did not publish on loopback");
        return new URL(`http://${address}`);
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
