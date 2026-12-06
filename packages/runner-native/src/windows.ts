import { SandboxError } from "@agentrail/sandbox";
import { jobObject, type NativeOptions } from "./driver.ts";
import { nativeProvider } from "./provider.ts";

export function createWindowsProvider(
  options: NativeOptions & {
    backend: "hyperv" | "wsl2";
    connection?: "internal-switch" | "hvsocket";
  },
) {
  const { backend } = options;
  const network = { gatewayOnly: true, inheritHostEnv: false, jobObject } as const;
  if (backend === "hyperv") {
    const connection = options.connection ?? "hvsocket";
    if (connection !== "internal-switch" && connection !== "hvsocket") {
      throw new SandboxError("unsupported", "Unsupported Hyper-V gateway connection");
    }
    return nativeProvider("win32", options, {
      ...network,
      backend,
      connection,
      natDisabled: true,
      disposable: true,
    });
  }
  if (backend !== "wsl2") throw new SandboxError("unsupported", "Unsupported Windows isolation");
  return nativeProvider(
    "win32",
    { ...options, capacity: Math.min(1, options.capacity) },
    {
      ...network,
      backend,
      mirroredNetworking: false,
      localhostForwarding: false,
      interop: Object.freeze({ enabled: false }),
      automount: Object.freeze({ enabled: false }),
    },
  );
}
