import type { ProcessExit, SandboxSignal } from "@agentrail/sandbox";
import {
  createMacOSProvider,
  createWindowsProvider,
  type NativeBackend,
  type NativeDriver,
  type NativeInspection,
  type NativeLaunch,
} from "../src/index.ts";
import { memoryTree } from "./workspace-fixture.ts";

async function* stream(text: string) {
  yield new TextEncoder().encode(text);
}

export function fakeHost(backend: NativeBackend) {
  const events: string[] = [];
  const launches: NativeLaunch[] = [];
  const execs: { cwd: string; env: Record<string, string> }[] = [];
  const fixtures: {
    inspect?: (value: NativeInspection) => NativeInspection;
    failShutdown?: boolean;
    failStart?: boolean;
  } = {};
  let locked = false;
  const driver: NativeDriver = {
    async inspect(policy) {
      const inspection = {
        policy,
        versions: { backend: "fixture-v1" },
        gatewayOnlyEgress: true,
        ...(policy.backend === "dedicated_account" && { perUidEgressDenied: true }),
      } as const;
      return fixtures.inspect?.(inspection) ?? inspection;
    },
    async lockHostAccount() {
      if (locked) throw new Error("host account busy");
      locked = true;
      events.push("lock");
      return async () => {
        locked = false;
        events.push("unlock");
      };
    },
    async shutdownWsl(command) {
      events.push(command.join(" "));
      return !fixtures.failShutdown;
    },
    async start(launch) {
      launches.push(launch);
      events.push("start");
      if (fixtures.failStart) throw new Error("start failed");
      const { tree } = memoryTree();
      const active = new Set<(status: ProcessExit) => void>();
      return {
        async inspect() {
          return driver.inspect(launch.policy);
        },
        withWorkspace: (run) => run(tree),
        async spawn(argv, options) {
          events.push("spawn");
          execs.push(options);
          const { promise, resolve } = Promise.withResolvers<ProcessExit>();
          active.add(resolve);
          void promise.then(() => active.delete(resolve));
          if (argv[0] !== "sleep") resolve({ reason: "exit", code: 0 });
          return {
            stdout: stream(argv.join("|")),
            stderr: stream("stderr"),
            exit: promise,
            async killTree(signal: SandboxSignal) {
              events.push(`kill-tree:${signal}`);
              resolve({ reason: "killed", code: null });
            },
          };
        },
        async stop() {
          for (const finish of active) finish({ reason: "killed", code: null });
          events.push("stop");
        },
        async destroy() {
          events.push("destroy");
        },
      };
    },
  };

  const options = {
    driver,
    arch: "arm64" as const,
    capacity: 2,
    allowEnv: ["CI", "LANG", "WSLENV"],
  };
  const provider =
    backend === "vm" || backend === "dedicated_account"
      ? createMacOSProvider({
          ...options,
          backend,
          dedicatedAccount:
            backend === "dedicated_account" ? { enabled: true, uid: 501, egress: "pf" } : undefined,
        })
      : createWindowsProvider({ ...options, backend });
  const claim = {
    os: provider.placement.os,
    arch: provider.placement.arch,
    isolation: backend,
    tenantId: "tenant-1",
    tenancy:
      backend === "dedicated_account"
        ? ("trusted-single-tenant" as const)
        : ("hosted-multi-tenant" as const),
  };
  return { driver, options, fixtures, provider, claim, launches, execs, events };
}
