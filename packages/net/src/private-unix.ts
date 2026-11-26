import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { isAbsolute, join } from "node:path";

export interface PrivateUnixListener {
  target: `unix:/${string}`;
  close(): Promise<void>;
}

/** Start a dedicated browser or sync listener for a private factory-net exposure. */
export async function listenPrivateUnix(
  handle: RequestListener,
  stateDir: string,
): Promise<PrivateUnixListener> {
  if (!isAbsolute(stateDir))
    throw new Error("private Unix listener requires an absolute state dir");
  const dir = await mkdtemp(join(stateDir, "fn-"));
  const socket = join(dir, "http.sock");
  const server = createServer(handle);
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    closing ??= new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }).then(() => rm(dir, { recursive: true, force: true }));
    return closing;
  }
  try {
    await chmod(dir, 0o700);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(socket, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { target: `unix:/${socket.slice(1)}`, close };
}
