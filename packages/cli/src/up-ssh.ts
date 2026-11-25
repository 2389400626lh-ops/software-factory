import type { PoolSpec } from "@agentrail/contracts";
import { SandboxError, type SandboxProvider } from "@agentrail/sandbox";
import { createSshProvider, openSshReverseTunnel } from "@agentrail/sandbox/ssh";
import type { Result } from "@agentrail/workflow";
import type { AgentSandboxes, AttemptLane } from "./up-sandboxes.ts";

type SshPool = {
  provider: SandboxProvider;
  open(ports: readonly number[], signal: AbortSignal): ReturnType<typeof openSshReverseTunnel>;
  endpoint: string;
};

export function sshPool(pool: PoolSpec): Result<SshPool | undefined> {
  const candidates = pool.providers.filter((provider) => provider.type === "ssh");
  const first = candidates[0];
  if (!first) return { ok: true, value: undefined };
  const refused = (message: string): Result<never> => ({
    ok: false,
    error: { code: "ssh_pool_unsupported", message: `${message} (ADR-0012)` },
  });
  if (candidates.length > 1) return refused("supports one SSH endpoint per pool");
  const config = first.config;
  if (config?.egress !== "tunnels-only")
    return refused("requires SSH config.egress: tunnels-only on a dedicated, restricted VM");
  if (first.isolation !== "vm") return refused("requires isolation: vm for SSH agent sandboxes");
  const { host, port, user, identityFile, knownHostsFile, workspaceParent } = config;
  if (
    typeof host !== "string" ||
    typeof user !== "string" ||
    typeof identityFile !== "string" ||
    typeof knownHostsFile !== "string" ||
    (port !== undefined && typeof port !== "number") ||
    (workspaceParent !== undefined && typeof workspaceParent !== "string")
  )
    return refused("has invalid SSH settings: supply host, user, identityFile and knownHostsFile");

  const options = {
    host,
    user,
    identityFile,
    knownHostsFile,
    ...(port !== undefined ? { port } : {}),
    ...(workspaceParent !== undefined ? { workspaceParent } : {}),
  };
  try {
    return {
      ok: true,
      value: {
        endpoint: JSON.stringify([host.toLowerCase(), port ?? 22]),
        provider: createSshProvider(options),
        open: (ports, signal) => openSshReverseTunnel(options, ports, signal),
      },
    };
  } catch {
    return refused("has invalid SSH settings");
  }
}

type Forwarder = { url: string; close(): Promise<void> };

function loopbackPort(authority: string): number | undefined {
  const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(authority)?.[1]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

export function sshSandboxes(
  forwardModel: (url: string, token: string) => Promise<Forwarder>,
): AgentSandboxes {
  const lanes = new Map<string, () => Promise<void>>();
  let stopping = false;
  return {
    types: ["ssh"],
    async open(context, signal) {
      const selected = sshPool(context.pool.spec);
      if (!selected.ok) return selected;
      const ssh = selected.value;
      const failed = (code: string, message: string): Result<never> => ({
        ok: false,
        error: { code, message },
      });
      const stopped = () => failed("ssh_lane_closed", "the SSH lane is closed");
      if (!ssh) return failed("no_sandbox_provider", "no SSH provider in the pool");
      if (stopping || signal.aborted) return stopped();
      if (lanes.has(ssh.endpoint))
        throw new SandboxError("unavailable", "the SSH endpoint already has an active lane");

      const halt = new AbortController();
      const forwarding = forwardModel(context.modelProxyUrl, context.runToken);
      let tunnel: ReturnType<SshPool["open"]> | undefined;
      let closing: Promise<void> | undefined;
      let gitPort: number | undefined;
      const close = () => {
        closing ??= (async () => {
          signal.removeEventListener("abort", onAbort);
          halt.abort();
          try {
            await (await tunnel?.catch(() => undefined))?.close();
          } finally {
            try {
              await (await forwarding.catch(() => undefined))?.close();
            } finally {
              lanes.delete(ssh.endpoint);
            }
          }
        })();
        return closing;
      };
      const onAbort = () => void close().catch(() => {});
      lanes.set(ssh.endpoint, close);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const forwarder = await forwarding;
        if (halt.signal.aborted) {
          await close();
          return stopped();
        }
        const { host: modelAuthority } = new URL(forwarder.url);
        const modelPort = loopbackPort(modelAuthority);
        if (modelPort === undefined)
          throw new SandboxError("invalid", "SSH model forwarder must use IPv4 loopback");
        const lane: AttemptLane = {
          modelProxyUrl: forwarder.url,
          sandboxes: {
            ssh: {
              provider: {
                ...ssh.provider,
                async create(spec) {
                  halt.signal.throwIfAborted();
                  if (gitPort === undefined || tunnel)
                    throw new SandboxError(
                      "invalid",
                      "SSH lane requires one git proxy destination",
                    );
                  tunnel = ssh.open([modelPort, gitPort], halt.signal);
                  await tunnel;
                  halt.signal.throwIfAborted();
                  return ssh.provider.create(spec);
                },
              },
              reach: "loopback",
              env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
            },
          },
          egress({ allow }) {
            // The agent executor opens the trusted git session before supplying these authorities.
            // The operator enforces the VM's network out of band; the adapter adds the two routes.
            const gitAuthority = allow.find((authority) => authority !== modelAuthority);
            gitPort =
              allow.length === 2 && allow.includes(modelAuthority) && gitAuthority
                ? loopbackPort(gitAuthority)
                : undefined;
            if (gitPort === undefined)
              return {
                ok: false,
                error: {
                  code: "egress_unsupported",
                  message: "SSH lanes require only the model and git proxies on IPv4 loopback",
                  retryable: false,
                },
              };
            return { ok: true, value: undefined };
          },
          close,
        };
        return { ok: true, value: lane };
      } catch (error) {
        await close();
        throw error;
      }
    },
    async close() {
      stopping = true;
      await Promise.all([...lanes.values()].map((close) => close()));
    },
  };
}
