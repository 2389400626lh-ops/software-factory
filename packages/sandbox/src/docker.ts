import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { noCapabilities, SandboxError, type SandboxProvider, type SandboxSpec } from "./index.ts";
import { positiveNumber, referenceProvider, unsupported } from "./reference.ts";
import { capture } from "./transport.ts";

export const dockerCapabilities = Object.freeze({ ...noCapabilities, egressControl: true });

const host = createHash("sha256")
  .update(`${hostname()}:${process.getuid?.()}`)
  .digest("hex")
  .slice(0, 16);
const ownerLabel = "io.agentrail.owner";
const scopeLabel = "io.agentrail.scope";
export const dockerProcessOwner = `${host}-${process.pid}`;

export function isDeadDockerOwner(owner: string): boolean {
  const [machine, pid, extra] = owner.split("-");
  if (machine !== host || !pid || !/^[1-9]\d{0,9}$/.test(pid) || extra !== undefined) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function dockerOwnerLabels(scope: string): Record<string, string> {
  return { [scopeLabel]: scope, [ownerLabel]: dockerProcessOwner };
}

export type DockerSandboxSpec = SandboxSpec & {
  resources?: NonNullable<SandboxSpec["resources"]> & { pids?: number };
};

export function createDockerProvider(options: {
  image: string;
  containerNamePrefix?: string;
  /** Apply the untrusted verifier's user and kernel restrictions. */
  untrusted?: boolean;
}): SandboxProvider {
  const docker = (args: readonly string[]) => ({ command: "docker", args });
  // Docker refuses `--cpus` above the host's CPU count (a GitHub runner for a private repository
  // has 2), so a runner's request is capped at what the Docker host has. Asked once; if Docker
  // can't say, the request is passed through as given.
  let hostCpus: Promise<number | undefined> | undefined;
  const dockerHostCpus = () =>
    (hostCpus ??= capture(docker(["info", "--format", "{{.NCPU}}"])).then(
      (out) => {
        const n = Number.parseInt(out.toString("utf8").trim(), 10);
        return Number.isSafeInteger(n) && n > 0 ? n : undefined;
      },
      () => undefined,
    ));
  const prefix = options.containerNamePrefix ?? "sf-p0-06";
  let startup: Promise<void> | undefined;

  async function reapStale() {
    const found = await capture(
      docker([
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        `label=${scopeLabel}=${prefix}`,
        "--format",
        `{{.ID}} {{.Label "${ownerLabel}"}}`,
      ]),
    );
    for (const line of found.toString().trim().split("\n")) {
      const [id, owner] = line.split(" ");
      if (!id || !/^[a-f0-9]{64}$/.test(id) || !owner || !isDeadDockerOwner(owner)) continue;
      await remove(id, `id=${id}`);
    }
  }

  function start() {
    startup ??= reapStale().catch((error) => {
      startup = undefined;
      throw error;
    });
    return startup;
  }

  async function remove(container: string, filter: string) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await capture(docker(["rm", "--force", container]));
        return;
      } catch {
        const found = await capture(docker(["ps", "-a", "-q", "--filter", filter]));
        if (!found.length) return;
        // A stopped --rm container is already being removed by Docker, and `rm --force` fails
        // while that runs. Removing a large writable layer can take seconds on a small CI runner;
        // Docker finishes it on its own, so don't wait for it (waiting counted against the gate's
        // time and made gates time out).
        const state = await capture(
          docker(["inspect", "--format", "{{.State.Status}}", container]),
        ).then(
          (out) => out.toString("utf8").trim(),
          () => "",
        );
        if (state === "" || state === "removing") return;
        await delay(100);
      }
    }
    throw new SandboxError("unavailable", "Could not remove sandbox container");
  }

  const provider = referenceProvider({
    id: "docker",
    isolation: "container",
    capabilities: dockerCapabilities,
    async provision(id, spec: DockerSandboxSpec) {
      if (spec.network?.mode === "allowlist") unsupported("domain or CIDR egress allowlists");
      if (spec.devcontainer !== undefined && spec.image === undefined) {
        throw new SandboxError("invalid", "Resolve devcontainer to an image before provisioning");
      }

      const image = spec.image ?? options.image;
      if (!image || image.startsWith("-"))
        throw new SandboxError("invalid", "Invalid image reference");
      const name = `${prefix}-${id}`;
      const root = `/tmp/${name}`;
      const args = ["run", "--detach", "--init", "--rm", "--name", name, "--entrypoint", "sleep"];
      for (const [key, value] of Object.entries({ ...spec.labels, ...dockerOwnerLabels(prefix) })) {
        args.push("--label", `${key}=${value}`);
      }
      if (options.untrusted) {
        args.push(
          "--user",
          "65534:65534",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--env",
          "HOME=/tmp",
        );
      }
      const pids = spec.resources?.pids ?? (options.untrusted ? 512 : undefined);
      if (pids !== undefined) {
        positiveNumber(pids, "pids");
        args.push("--pids-limit", String(pids));
      }
      if (spec.network?.mode === "deny-all") args.push("--network", "none");
      if (spec.resources?.cpus !== undefined) {
        positiveNumber(spec.resources.cpus, "cpus", false);
        const available = await dockerHostCpus();
        const cpus =
          available === undefined ? spec.resources.cpus : Math.min(spec.resources.cpus, available);
        args.push("--cpus", String(cpus));
      }
      if (spec.resources?.memoryMiB !== undefined) {
        positiveNumber(spec.resources.memoryMiB, "memoryMiB");
        args.push("--memory", `${spec.resources.memoryMiB}m`);
      }
      if (spec.resources?.diskGiB !== undefined) unsupported("disk size limits");

      await start();
      const invoke = (argv: readonly string[]) => docker(["exec", "-i", name, ...argv]);
      const destroy = () => remove(name, `name=^/${name}$`);
      try {
        // The reference timer starts after provision returns. Leave a grace period for provision
        // so very short leases still start, then let Docker enforce crash-time expiration.
        await capture(docker([...args, image, String(Math.ceil(spec.ttlMs / 1000) + 5)]));
        await capture(invoke(["python3", "-c", "import sys; assert sys.version_info >= (3, 12)"]));
        await capture(invoke(["mkdir", "-m", "700", root]));
      } catch (error) {
        await destroy();
        throw error;
      }

      return {
        root,
        invoke,
        async stop() {
          await capture(docker(["stop", "--time", "0", name]));
        },
        destroy,
      };
    },
  });
  return {
    ...provider,
    async list(labels) {
      await start();
      return provider.list(labels);
    },
  };
}
