import { randomUUID } from "node:crypto";
import { release } from "node:os";
import { isAbsolute } from "node:path";
import type { Sandbox } from "@agentrail/sandbox";
import type { NativeBackend, NativeDriver } from "./driver.ts";
import { type CanaryChannel, type CanaryResults, verifyCanary } from "./env.ts";
import { createMacOSProvider } from "./macos.ts";
import type { NativeProvider } from "./provider.ts";
import { createWindowsProvider } from "./windows.ts";

type Host = { os: string; arch: string; version: string };
type EgressProbe = "gateway" | "directTcp" | "directUdp" | "hostLoopback";
const egressProbes = ["gateway", "directTcp", "directUdp", "hostLoopback"] as const;

type Cleanup = {
  guest: boolean;
  processes: boolean;
  storage: boolean;
  gateway: boolean;
  utilityVm: boolean | null;
  fixtures: boolean;
};

export interface QualificationFixture {
  /** Use the live guest to probe a verified host-side positive control for this channel. */
  canary(box: Sandbox, channel: CanaryChannel): Promise<"denied" | "visible" | "inconclusive">;
  /** Use live reachable controls. An absent target or a probe error is inconclusive. */
  egress(box: Sandbox, probe: EgressProbe): Promise<"reachable" | "denied" | "inconclusive">;
  /** Remove all canary fixtures and independently check remnants after sandbox teardown. */
  cleanup(id: string | undefined): Promise<Cleanup | undefined>;
}

export interface QualificationDriver {
  driver: NativeDriver;
  dedicatedAccount?: Parameters<typeof createMacOSProvider>[0]["dedicatedAccount"];
  hyperVConnection?: NonNullable<Parameters<typeof createWindowsProvider>[0]["connection"]>;
  /** Seed only this synthetic marker in controlled host locations. Roll back partial setup on error. */
  seedCanary(marker: string): Promise<QualificationFixture>;
}

export type QualificationReport = {
  ok: boolean;
  dryRun: boolean;
  host: Host;
  backend: NativeBackend | null;
  backendVersions: Record<string, string>;
  canary: CanaryResults | null;
  egress: Record<EgressProbe, boolean> | null;
  perUidEgressDenied: boolean | null;
  cleanup: Cleanup | null;
  errors: string[];
};

function backendFor(host: Host, selected: string | undefined): NativeBackend | null {
  if (
    host.os === "darwin" &&
    (selected === undefined || selected === "vm" || selected === "dedicated_account")
  ) {
    return selected ?? "vm";
  }
  if (
    host.os === "win32" &&
    (selected === undefined || selected === "hyperv" || selected === "wsl2")
  ) {
    return selected ?? "hyperv";
  }
  return null;
}

function parseArgs(args: readonly string[]) {
  const driver = args.filter((arg) => arg.startsWith("--driver="));
  const backend = args.filter((arg) => arg.startsWith("--backend="));
  const dryRun = args.includes("--dry-run");
  const valid =
    driver.length <= 1 &&
    backend.length <= 1 &&
    args.length === driver.length + backend.length + Number(dryRun);
  return { dryRun, valid, driver: driver[0]?.slice(9), backend: backend[0]?.slice(10) };
}

async function verifyEgress(fixture: QualificationFixture, box: Sandbox) {
  const results = await Promise.all(
    egressProbes.map(async (probe) => {
      try {
        return (
          (await fixture.egress(box, probe)) === (probe === "gateway" ? "reachable" : "denied")
        );
      } catch {
        return false;
      }
    }),
  );
  const [gateway = false, directTcp = false, directUdp = false, hostLoopback = false] = results;
  return { gateway, directTcp, directUdp, hostLoopback };
}

function cleanupVerified(cleanup: Cleanup | undefined, backend: NativeBackend) {
  return (
    cleanup?.guest === true &&
    cleanup.processes === true &&
    cleanup.storage === true &&
    cleanup.gateway === true &&
    cleanup.fixtures === true &&
    (backend === "wsl2" ? cleanup.utilityVm === true : cleanup.utilityVm === null)
  );
}

export async function qualify({
  args,
  load,
  host = { os: process.platform, arch: process.arch, version: release() },
}: {
  args: readonly string[];
  load(path: string): Promise<QualificationDriver>;
  host?: Host;
}): Promise<QualificationReport> {
  const parsed = parseArgs(args);
  const backend = backendFor(host, parsed.backend);
  const report: QualificationReport = {
    ok: false,
    dryRun: parsed.dryRun,
    host,
    backend,
    backendVersions: {},
    canary: null,
    egress: null,
    perUidEgressDenied: null,
    cleanup: null,
    errors: [],
  };
  const fail = (error: string) => {
    report.errors.push(error);
    return report;
  };
  if (!parsed.valid) return fail("invalid-arguments");
  if (!backend || (host.arch !== "arm64" && host.arch !== "x64")) return fail("unsupported-host");
  if (parsed.dryRun) return fail("dry-run-isolation-unverified");
  if (!parsed.driver || !isAbsolute(parsed.driver)) return fail("absolute-driver-path-required");

  let config: QualificationDriver;
  try {
    config = await load(parsed.driver);
  } catch {
    return fail("driver-load");
  }
  let provider: NativeProvider;
  try {
    const options = { arch: host.arch, capacity: 1, driver: config.driver } as const;
    provider =
      backend === "vm" || backend === "dedicated_account"
        ? createMacOSProvider({ ...options, backend, dedicatedAccount: config.dedicatedAccount })
        : createWindowsProvider({
            ...options,
            backend,
            ...(config.hyperVConnection && { connection: config.hyperVConnection }),
          });
    const inspection = await provider.inspect();
    report.backendVersions = Object.fromEntries(
      Object.entries(inspection.versions).filter(
        ([name, version]) => /^[\w.-]{1,64}$/.test(name) && /^[\w.+ -]{1,100}$/.test(version),
      ),
    );
    if (!Object.keys(report.backendVersions).length) return fail("invalid-backend-versions");
    if (backend === "dedicated_account")
      report.perUidEgressDenied = inspection.perUidEgressDenied === true;
  } catch {
    return fail("isolation-preflight");
  }

  let fixture: QualificationFixture;
  try {
    fixture = await config.seedCanary(`test-token-native-${randomUUID()}`);
  } catch {
    return fail("canary-setup");
  }

  let box: Sandbox | undefined;
  try {
    const reservation = await provider.reserve({
      ...provider.placement,
      tenantId: "native-qualification",
      tenancy: backend === "dedicated_account" ? "trusted-single-tenant" : "hosted-multi-tenant",
    });
    box = await reservation.create({ ttlMs: 60_000, network: { mode: "allow-all" } });
    const live = box;
    report.canary = await verifyCanary((channel) => fixture.canary(live, channel));
    report.egress = await verifyEgress(fixture, live);
    if (!Object.values(report.canary).every(Boolean)) fail("canary-isolation");
    if (!Object.values(report.egress).every(Boolean)) fail("egress-isolation");
  } catch {
    fail("guest-qualification");
  } finally {
    try {
      await box?.destroy();
    } catch {
      fail("sandbox-teardown");
    }
    try {
      const cleanup = await fixture.cleanup(box?.id);
      if (cleanup) {
        report.cleanup = {
          guest: cleanup.guest === true,
          processes: cleanup.processes === true,
          storage: cleanup.storage === true,
          gateway: cleanup.gateway === true,
          utilityVm: cleanup.utilityVm === null ? null : cleanup.utilityVm === true,
          fixtures: cleanup.fixtures === true,
        };
      }
      if (!cleanupVerified(report.cleanup ?? undefined, backend)) fail("cleanup-unverified");
    } catch {
      fail("cleanup-unverified");
    }
  }
  report.ok = report.errors.length === 0;
  return report;
}
