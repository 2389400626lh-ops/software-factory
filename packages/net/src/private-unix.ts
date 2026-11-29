import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * The longest socket path this places: macOS caps a Unix socket's path at 104 bytes (Linux at
 * 108), counting the terminating NUL.
 */
const MAX_SOCKET_PATH = 100;
/** `fn-` and `mkdtemp`'s six characters, the separator, and `http.sock`. */
const SUFFIX = "/fn-XXXXXX/http.sock".length;

/**
 * Where the listener's private directory goes: in the state directory, or, when that would make
 * the socket's path too long, under the system's temp directory (then `/tmp`). The directory is
 * still made with a random name and mode 0700, so only its owner reaches the socket.
 */
function base(stateDir: string): string {
  for (const dir of [stateDir, tmpdir(), "/tmp"])
    if (Buffer.byteLength(dir) + SUFFIX <= MAX_SOCKET_PATH) return dir;
  throw new Error(`no directory gives a socket path under ${MAX_SOCKET_PATH} bytes`);
}

export interface PrivateUnixListener {
  target: `unix:/${string}`;
  close(): Promise<void>;
}

/** Start a dedicated browser or sync listener for a private factory-net exposure. */
export async function listenPrivateUnix(
  handle: RequestListener,
  stateDir: string,
  options?: { authorizeContinue?: boolean },
): Promise<PrivateUnixListener> {
  if (!isAbsolute(stateDir))
    throw new Error("private Unix listener requires an absolute state dir");
  const dir = await mkdtemp(join(base(stateDir), "fn-"));
  const socket = join(dir, "http.sock");
  const server = createServer(handle);
  if (options?.authorizeContinue) server.on("checkContinue", handle);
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
