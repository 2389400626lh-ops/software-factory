import { isIP } from "node:net";
import { posix } from "node:path";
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

/** Directory and process lifecycle on a pre-provisioned, trusted SSH host. */
export function createSshProvider(options: SshOptions): SandboxProvider {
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

  const baseArgs = [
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
    "ClearAllForwardings=yes",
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
    "--",
    host,
  ];
  const invoke = (argv: readonly string[]) => ({
    command: "ssh",
    args: [...baseArgs, argv.map(shellQuote).join(" ")],
  });

  return referenceProvider({
    id: "ssh",
    isolation: "direct",
    capabilities: noCapabilities,
    async provision(id, spec) {
      rejectHostResources(spec);
      const root = posix.join(parent, `sf-p0-06-${id}`);
      await capture(invoke(["python3", "-c", "import sys; assert sys.version_info >= (3, 12)"]));
      await capture(invoke(["mkdir", "-m", "700", "--", root]));
      return {
        root,
        invoke,
        async destroy() {
          await capture(invoke(["rm", "-rf", "--", root]));
        },
      };
    },
  });
}
