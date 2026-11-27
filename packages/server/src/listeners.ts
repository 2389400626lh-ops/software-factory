import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { type ExposeRequest, listenPrivateUnix } from "../../net/src/index.ts";
import type { TeamOptions } from "./team.ts";

type Fetch = (request: Request) => Response | Promise<Response>;

/** factory up holds the state directory's exclusive store lock while starting. After
 * an unclean stop the old inode can survive even though its listener is gone. */
async function removeStaleSocket(path: string) {
  const old = await lstat(path, { bigint: true });
  if (!old.isSocket() || Number(old.uid) !== process.getuid?.()) return false;
  const refused = await new Promise<boolean>((resolve) => {
    const probe = connect(path);
    const finish = (stale: boolean) => {
      probe.destroy();
      resolve(stale);
    };
    probe.once("connect", () => finish(false));
    probe.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    probe.setTimeout(1000, () => finish(false));
  });
  if (!refused) return false;
  const current = await lstat(path, { bigint: true });
  if (old.dev !== current.dev || old.ino !== current.ino || old.ctimeNs !== current.ctimeNs)
    return false;
  await unlink(path);
  return true;
}

/** A fixed path in the owner's private state directory, shared with the CLI. The
 * directory protects the socket even during the interval between listen and chmod. */
export async function ownerListener(path: string, fetch: Fetch) {
  if (!isAbsolute(path)) throw new Error("owner socket requires an absolute path");
  const dir = await lstat(dirname(path));
  if (!dir.isDirectory() || (dir.mode & 0o777) !== 0o700 || dir.uid !== process.getuid?.())
    throw new Error("owner socket requires an owned 0700 state directory");
  const server = createServer(getRequestListener(fetch, { overrideGlobalObjects: false }));
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  const bind = () =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
  try {
    await bind();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || !(await removeStaleSocket(path)))
      throw error;
    await bind();
  }
  try {
    await chmod(path, 0o600);
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

export type TailnetListenerOptions = NonNullable<TeamOptions["tailnet"]> & {
  /** Use PEM files for the HTTPS listener. The team app uses tls: "tailnet-cert" for its HTTPS origin check. */
  tlsFiles?: NonNullable<ExposeRequest["tlsFiles"]>;
};

export async function tailnetListener(options: TailnetListenerOptions, fetch: Fetch) {
  const tls = options.tls ?? "none";
  const handle: Fetch =
    tls === "none"
      ? fetch
      : (request) => {
          // The Unix hop is HTTP. Set the browser-facing scheme from the listener configuration.
          const url = new URL(request.url);
          url.protocol = "https:";
          url.port = String(options.port);
          const init: RequestInit & { duplex?: "half" } = {
            method: request.method,
            headers: request.headers,
            signal: request.signal,
            ...(request.body === null ? {} : { body: request.body, duplex: "half" }),
          };
          return fetch(new Request(url.href, init));
        };
  const socket = await listenPrivateUnix(
    getRequestListener(handle, { overrideGlobalObjects: false }),
    options.stateDir,
  );
  try {
    const result = await options.net.expose({
      target: socket.target,
      port: options.port,
      private: true,
      ...(options.tlsFiles ? { tls: "files", tlsFiles: options.tlsFiles } : { tls }),
    });
    if (!result.ok) throw new Error(`tailnet browser exposure failed: ${result.error.message}`);
    return {
      async close() {
        try {
          await options.net.unexpose(options.port);
        } finally {
          await socket.close();
        }
      },
    };
  } catch (error) {
    await socket.close();
    throw error;
  }
}
