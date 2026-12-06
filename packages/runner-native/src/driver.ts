import type { ExecOptions, ProcessExit, SandboxSignal, SandboxSpec } from "@agentrail/sandbox";
import type { WithWorkspace } from "./paths.ts";

export type NativeOS = "darwin" | "win32";
export type NativeArch = "arm64" | "x64";
export type NativeBackend = "vm" | "dedicated_account" | "hyperv" | "wsl2";

export type NativePlacement = Readonly<{
  os: NativeOS;
  arch: NativeArch;
  isolation: NativeBackend;
  capacity: number;
}>;

export type NativeClaimRequest = Readonly<
  Omit<NativePlacement, "capacity"> & {
    tenantId: string;
    tenancy: "hosted-multi-tenant" | "trusted-single-tenant";
  }
>;

const jobObject = Object.freeze({ killOnClose: true, allowBreakaway: false } as const);

export { jobObject };

export type NativePolicy = Readonly<
  {
    gatewayOnly: true;
    inheritHostEnv: false;
  } & (
    | { backend: "vm"; connection: "virtio-vsock"; natDisabled: true; disposable: true }
    | { backend: "dedicated_account"; uid: number; perUidEgress: "pf" | "network-extension" }
    | {
        backend: "hyperv";
        connection: "internal-switch" | "hvsocket";
        natDisabled: true;
        disposable: true;
        jobObject: typeof jobObject;
      }
    | {
        backend: "wsl2";
        mirroredNetworking: false;
        localhostForwarding: false;
        interop: Readonly<{ enabled: false }>;
        automount: Readonly<{ enabled: false }>;
        jobObject: typeof jobObject;
      }
  )
>;

export type NativeInspection = Readonly<{
  /** Effective policy read back from the host or launched guest configuration. */
  policy: NativePolicy;
  versions: Readonly<Record<string, string>>;
  /** A positive control reached the gateway and direct egress was denied. */
  gatewayOnlyEgress: boolean;
  /** Mandatory for dedicated-account mode. Evidence is scoped to policy.uid and its filter. */
  perUidEgressDenied?: boolean;
}>;

export type NativeLaunch = Readonly<
  Omit<SandboxSpec, "env" | "network" | "ports" | "volumes" | "secretBindings" | "snapshot"> & {
    id: string;
    policy: NativePolicy;
    placement: NativePlacement;
    claim: NativeClaimRequest;
    network: NonNullable<SandboxSpec["network"]>;
  }
>;

export type NativeExecOptions = Omit<ExecOptions, "cwd" | "env" | "envMode"> & {
  cwd: string;
  env: Record<string, string>;
};

export type NativeProcess = {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exit: Promise<ProcessExit>;
  writeStdin?(bytes: Uint8Array): Promise<void>;
  killTree(signal: SandboxSignal): Promise<void>;
};

export interface NativeSession {
  inspect(): Promise<NativeInspection>;
  withWorkspace: WithWorkspace;
  /**
   * Resolve cwd under the pinned guest root using the same path rules as
   * files. Windows must attach the process to its non-breakaway Job Object
   * before any user code runs. Exit and killTree cover the entire process tree.
   */
  spawn(argv: readonly string[], options: NativeExecOptions): Promise<NativeProcess>;
  /** Fence new operations, cancel in-flight operations, and stop and reap all guest processes. */
  stop(): Promise<void>;
  /** Idempotently remove the guest, writable storage and any gateway binding. */
  destroy(): Promise<void>;
}

export interface NativeDriver {
  /** Check live host prerequisites and verify the required effective isolation before admission. */
  inspect(policy: NativePolicy): Promise<NativeInspection>;
  /**
   * Enforce the required quotas and gateway policy before returning. The
   * image and devcontainer are operator-approved inputs. Reconcile and remove
   * any partial provisioning before rejecting start.
   */
  start(launch: NativeLaunch): Promise<NativeSession>;
  /**
   * WSL2 only. Atomically lock the actual Windows host account across all worker
   * processes. Bind to a stable account SID, never a caller-selected tenant/id.
   * A contending worker fails promptly. Release is idempotent.
   */
  lockHostAccount?(): Promise<() => Promise<void>>;
  /**
   * WSL2 only. Execute the literal argv under the locked account, and verify
   * the shared utility VM stopped before returning true. A stale worker lock
   * must never allow a job to start until this reset has succeeded.
   */
  shutdownWsl?(argv: readonly ["wsl.exe", "--shutdown"]): Promise<boolean>;
}

export type NativeOptions = {
  arch: NativeArch;
  capacity: number;
  driver: NativeDriver;
  allowEnv?: readonly string[];
};
