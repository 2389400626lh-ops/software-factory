import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { noCapabilities, SandboxError, type SandboxProvider } from "./index.ts";
import { referenceProvider, rejectHostResources } from "./reference.ts";
import { capture, shellQuote } from "./transport.ts";

export type SshOptions = {
  host: string;
  port?: number;
  user: string;
  identityFile: string;
  knownHostsFile: string;
  workspaceParent?: string;
};

function sshConnectionArgs(options: SshOptions): string[] {
  const { host, user, port = 22, identityFile, knownHostsFile } = options;
  const parent = posix.normalize(options.workspaceParent ?? "/tmp");
  if (
    !(isIP(host) || /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) ||
    !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(user) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !parent.startsWith("/") ||
    parent.includes("\0") ||
    !identityFile ||
    !knownHostsFile
  ) {
    throw new SandboxError("invalid", "Invalid SSH provider configuration");
  }

  return [
    "-F",
    "/dev/null",
    "-T",
    "-p",
    String(port),
    "-l",
    user,
    "-i",
    identityFile,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    `UserKnownHostsFile="${knownHostsFile.replaceAll('"', '\\"')}"`,
    "-o",
    "ConnectTimeout=5",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=2",
  ];
}

/** Directory and process lifecycle on a pre-provisioned, trusted SSH host. */
export function createSshProvider(options: SshOptions): SandboxProvider {
  const baseArgs = [
    ...sshConnectionArgs(options),
    "-o",
    "ClearAllForwardings=yes",
    "--",
    options.host,
  ];
  const parent = posix.normalize(options.workspaceParent ?? "/tmp");
  const invoke = (argv: readonly string[]) => ({
    command: "ssh",
    args: [...baseArgs, argv.map(shellQuote).join(" ")],
  });

  return referenceProvider({
    id: "ssh",
    isolation: "direct",
    capabilities: { ...noCapabilities, exposedPorts: true },
    async provision(id, spec) {
      rejectHostResources(spec);
      const root = posix.join(parent, `sf-p0-06-${id}`);
      await capture(invoke(["python3", "-c", "import sys; assert sys.version_info >= (3, 12)"]));
      await capture(invoke(["mkdir", "-m", "700", "--", root]));
      const ports = new Map<number, Promise<URL>>();
      const controller = new AbortController();
      const shared = spec.ports?.length ? reverseMasters.get(options) : undefined;
      const own =
        spec.ports?.length && !shared ? openSshMaster(options, [], controller.signal) : undefined;
      try {
        await own;
      } catch (error) {
        await capture(invoke(["rm", "-rf", "--", root]));
        throw error;
      }
      return {
        root,
        invoke,
        async expose(port) {
          const master = shared ?? (await own);
          if (!master) throw new SandboxError("unsupported", "No SSH preview control connection");
          let opened = ports.get(port);
          if (!opened) {
            opened = master.localForward(id, port);
            ports.set(port, opened);
            void opened.catch(() => ports.delete(port));
          }
          return opened;
        },
        async destroy() {
          try {
            if (shared) {
              const opened = await Promise.allSettled(ports.values());
              await Promise.all(
                opened.flatMap((result) =>
                  result.status === "fulfilled" ? [shared.cancelForward(result.value)] : [],
                ),
              );
            }
          } finally {
            controller.abort();
            await (await own)?.close();
            await capture(invoke(["rm", "-rf", "--", root]));
          }
        },
      };
    },
  });
}

// A pipe owned by the worker is the tunnel lease. If the worker is killed, the
// watcher sees EOF and stops SSH even when a forwarded TCP channel is active.
const TUNNEL_WATCHDOG = `
  dir=$1
  shift
  ssh "$@" </dev/null &
  ssh_pid=$!
  exec 3<&0
  (
    IFS= read -r _ <&3 || :
    kill "$ssh_pid" 2>/dev/null || :
  ) &
  watcher=$!
  trap 'kill "$watcher" 2>/dev/null || :; rm -f "$dir/control"; rmdir "$dir" 2>/dev/null || :' EXIT
  wait "$ssh_pid"
`;

const exec = promisify(execFile);
const SSH_START_TIMEOUT_MS = 10_000;

/** Expose only fixed loopback ports, with the same port on both ends of each forward. */
export async function openSshReverseTunnel(
  options: SshOptions,
  ports: readonly number[],
  signal: AbortSignal,
): Promise<{ close(): Promise<void> }> {
  if (
    !ports.length ||
    new Set(ports).size !== ports.length ||
    ports.some((port) => !Number.isInteger(port) || port < 1024 || port > 65535)
  )
    throw new SandboxError("invalid", "Invalid SSH reverse tunnel ports");
  const master = await openSshMaster(options, ports, signal);
  reverseMasters.set(options, master);
  const forget = () => {
    if (reverseMasters.get(options) === master) reverseMasters.delete(options);
  };
  signal.addEventListener("abort", forget, { once: true });
  return {
    async close() {
      signal.removeEventListener("abort", forget);
      forget();
      await master.close();
    },
  };
}

type SshMaster = Awaited<ReturnType<typeof openSshMaster>>;
const reverseMasters = new WeakMap<SshOptions, SshMaster>();

async function openSshMaster(options: SshOptions, ports: readonly number[], signal: AbortSignal) {
  const base = sshConnectionArgs(options);
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "sf-ssh-"));
  const socket = join(dir, "control");
  const destination = ["--", options.host];
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const child = spawn(
    "sh",
    [
      "-c",
      TUNNEL_WATCHDOG,
      "sf-ssh-watchdog",
      dir,
      ...base,
      "-M",
      "-N",
      "-S",
      socket,
      ...destination,
    ],
    { env, stdio: ["pipe", "ignore", "ignore"] },
  );
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  let stopped = false;
  const exited = new Promise<void>((resolve) =>
    child.once("close", () => {
      stopped = true;
      resolve();
    }),
  );

  let closing: Promise<void> | undefined;
  function close() {
    closing ??= (async () => {
      signal.removeEventListener("abort", onAbort);
      child.stdin.end();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(new SandboxError("timeout", "Closing the SSH reverse tunnel timed out"));
            }, SSH_START_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        await rm(dir, { recursive: true, force: true });
      }
    })();
    return closing;
  }
  const onAbort = () => void close().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const deadline = Date.now() + SSH_START_TIMEOUT_MS;
    while (!existsSync(socket)) {
      if (stopped || Date.now() >= deadline) throw new Error("SSH control socket unavailable");
      await delay(25, undefined, { signal });
    }
    // The master reports -O forward success after sshd acknowledges every bind.
    const forwards = ports.flatMap((port) => ["-R", `127.0.0.1:${port}:127.0.0.1:${port}`]);
    const command = (operation: "forward" | "cancel", args: readonly string[]) =>
      exec("ssh", [...base, "-S", socket, "-O", operation, ...args, ...destination], {
        env,
        signal,
        timeout: SSH_START_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    if (forwards.length) await command("forward", forwards);
    signal.throwIfAborted();
    const local = new Map<string, string>();
    return {
      close,
      async localForward(id: string, port: number) {
        const path = join(dir, `${id.slice(0, 8)}-${port}.sock`);
        const mapping = `${path}:127.0.0.1:${port}`;
        try {
          await command("forward", ["-L", mapping]);
          if (!lstatSync(path).isSocket()) throw new Error("No SSH preview socket");
          local.set(path, mapping);
          return new URL(`unix:${path}`);
        } catch {
          await command("cancel", ["-L", mapping]).catch(() => {});
          await rm(path, { force: true });
          throw new SandboxError("unavailable", "Could not establish the SSH preview forward");
        }
      },
      async cancelForward(url: URL) {
        const mapping = local.get(url.pathname);
        if (!mapping) return;
        try {
          if (!signal.aborted && !stopped) await command("cancel", ["-L", mapping]);
        } finally {
          local.delete(url.pathname);
          await rm(url.pathname, { force: true });
        }
      },
    };
  } catch {
    await close();
    throw new SandboxError("unavailable", "Could not establish the SSH reverse tunnel");
  }
}
