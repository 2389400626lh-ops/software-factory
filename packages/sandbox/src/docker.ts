import { noCapabilities, SandboxError, type SandboxProvider } from "./index.ts";
import { positiveNumber, referenceProvider, unsupported } from "./reference.ts";
import { capture } from "./transport.ts";

export const dockerCapabilities = Object.freeze({ ...noCapabilities, egressControl: true });

export function createDockerProvider(options: {
  image: string;
  containerNamePrefix?: string;
}): SandboxProvider {
  const docker = (args: readonly string[]) => ({ command: "docker", args });

  return referenceProvider({
    id: "docker",
    isolation: "container",
    capabilities: dockerCapabilities,
    async provision(id, spec) {
      if (spec.network?.mode === "allowlist") unsupported("domain or CIDR egress allowlists");
      if (spec.devcontainer !== undefined && spec.image === undefined) {
        throw new SandboxError("invalid", "Resolve devcontainer to an image before provisioning");
      }

      const image = spec.image ?? options.image;
      if (!image || image.startsWith("-"))
        throw new SandboxError("invalid", "Invalid image reference");
      const name = `${options.containerNamePrefix ?? "sf-p0-06"}-${id}`;
      const root = `/tmp/${name}`;
      const args = ["run", "--detach", "--init", "--name", name, "--entrypoint", "sleep"];
      if (spec.network?.mode === "deny-all") args.push("--network", "none");
      if (spec.resources?.cpus !== undefined) {
        positiveNumber(spec.resources.cpus, "cpus", false);
        args.push("--cpus", String(spec.resources.cpus));
      }
      if (spec.resources?.memoryMiB !== undefined) {
        positiveNumber(spec.resources.memoryMiB, "memoryMiB");
        args.push("--memory", `${spec.resources.memoryMiB}m`);
      }
      if (spec.resources?.diskGiB !== undefined) unsupported("disk size limits");

      const invoke = (argv: readonly string[]) => docker(["exec", "-i", name, ...argv]);
      async function destroy() {
        try {
          await capture(docker(["rm", "--force", name]));
        } catch {
          const found = await capture(docker(["ps", "-a", "-q", "--filter", `name=^/${name}$`]));
          if (found.length)
            throw new SandboxError("unavailable", "Could not remove sandbox container");
        }
      }
      try {
        await capture(docker([...args, image, "infinity"]));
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
}
