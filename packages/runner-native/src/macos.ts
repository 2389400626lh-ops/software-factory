import { SandboxError } from "@agentrail/sandbox";
import type { NativeOptions, NativePolicy } from "./driver.ts";
import { nativeProvider } from "./provider.ts";

type DedicatedAccount = Readonly<{
  enabled: boolean;
  uid: number;
  egress: "pf" | "network-extension";
}>;

export function createMacOSProvider(
  options: NativeOptions & {
    backend: "vm" | "dedicated_account";
    dedicatedAccount?: DedicatedAccount | undefined;
  },
) {
  const { backend, dedicatedAccount } = options;
  const network = { gatewayOnly: true, inheritHostEnv: false } as const;
  if (backend === "vm") {
    return nativeProvider("darwin", options, {
      ...network,
      backend,
      connection: "virtio-vsock",
      natDisabled: true,
      disposable: true,
    });
  }
  if (backend !== "dedicated_account")
    throw new SandboxError("unsupported", "Unsupported macOS isolation");
  const uid = dedicatedAccount?.uid ?? 0;
  const egress = dedicatedAccount?.egress;
  const policy: NativePolicy | undefined =
    dedicatedAccount?.enabled === true &&
    Number.isSafeInteger(uid) &&
    uid > 0 &&
    (egress === "pf" || egress === "network-extension")
      ? { ...network, backend, uid, perUidEgress: egress }
      : undefined;
  return nativeProvider("darwin", options, policy, backend);
}
