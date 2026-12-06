import { describe, expect, it } from "vitest";
import {
  createMacOSProvider,
  createWindowsProvider,
  type NativeBackend,
  type NativeInspection,
} from "../src/index.ts";
import { fakeHost } from "./driver-fixture.ts";

describe("native adapter conformance", () => {
  for (const tier of ["vm", "dedicated_account", "hyperv", "wsl2"] as const) {
    describe(tier, () => {
      it("checks placement before invoking a worker claim", async () => {
        const { claim, launches, provider } = fakeHost(tier);
        let consumed = 0;
        async function workerClaim(isolation: NativeBackend) {
          const reservation = await provider.reserve({ ...claim, isolation });
          try {
            consumed++;
          } finally {
            await reservation.release();
          }
        }
        await expect(workerClaim(tier === "vm" ? "hyperv" : "vm")).rejects.toThrow();
        expect(consumed).toBe(0);
        expect(launches).toHaveLength(0);
      });

      it("runs commands and guarded files with quotas and explicit guest environment", async () => {
        const { claim, launches, execs, events, provider } = fakeHost(tier);
        const permit = await provider.reserve(claim);
        const box = await permit.create({
          ttlMs: 10_000,
          env: { CI: "true", HOME: "/host", WSLENV: "HOST_SECRET" },
          resources: { cpus: 2, memoryMiB: 128, pids: 8, diskGiB: 1 },
          labels: { task: "test" },
          network: { mode: "deny-all" },
        });
        try {
          const proc = await box.exec(["print", "x|y"], {
            cwd: "work",
            env: { LANG: "C", SSH_AUTH_SOCK: "host.sock" },
          });
          expect(await proc.exit).toEqual({ reason: "exit", code: 0 });
          expect(execs[0]?.cwd).toBe("work");
          expect({ ...execs[0]?.env }).toEqual({ CI: "true", LANG: "C" });
          expect(launches[0]?.resources).toEqual({ cpus: 2, memoryMiB: 128, pids: 8, diskGiB: 1 });
          await box.files.write("a/b", Uint8Array.of(3, 5));
          await box.files.putTar("restored", box.files.getTar("a"));
          expect([...(await box.files.read("restored/b"))]).toEqual([3, 5]);
          await expect(box.files.read("../host")).rejects.toThrow();
          expect(await provider.list({ task: "test" })).toHaveLength(1);
          expect(await provider.list({ task: "other" })).toHaveLength(0);
          const timed = await box.exec(["sleep"], { timeoutMs: 10 });
          expect(await timed.exit).toEqual({ reason: "timeout", code: null });
          expect(events).toContain("kill-tree:SIGKILL");
          const killed = await box.exec(["sleep"]);
          await killed.kill("SIGINT");
          expect(await killed.exit).toEqual({ reason: "killed", code: null });
          const stopped = await box.exec(["sleep"]);
          await box.stop();
          expect(await stopped.exit).toEqual({ reason: "killed", code: null });
          await expect(box.exec(["print"])).rejects.toThrow();
          await expect(box.files.read("a/b")).rejects.toThrow();
        } finally {
          await Promise.all([box.destroy(), box.destroy()]);
        }
        expect(await provider.list()).toEqual([]);
        expect(events.filter((event) => event === "destroy")).toHaveLength(1);
      });
    });
  }

  it("forces a macOS VM to use only vsock with NAT disabled", async () => {
    const { provider, fixtures } = fakeHost("vm");
    expect(provider.placement).toMatchObject({
      os: "darwin",
      arch: "arm64",
      isolation: "vm",
      capacity: 2,
    });
    fixtures.inspect = (inspection) =>
      ({
        ...inspection,
        policy: { ...inspection.policy, natDisabled: false },
      }) as unknown as NativeInspection;
    await expect(provider.create({ ttlMs: 100 })).rejects.toThrow();
  });

  it("rejects dedicated accounts unless opted in, trusted, and per-UID egress is proven", async () => {
    const { provider, claim, options, fixtures } = fakeHost("dedicated_account");
    const disabled = createMacOSProvider({ ...options, backend: "dedicated_account" });
    await expect(disabled.reserve(claim)).rejects.toThrow();
    await expect(provider.create({ ttlMs: 500 })).rejects.toThrow();
    await expect(provider.reserve({ ...claim, tenancy: "hosted-multi-tenant" })).rejects.toThrow();
    fixtures.inspect = (inspection) => ({ ...inspection, gatewayOnlyEgress: false });
    await expect(provider.reserve(claim)).rejects.toThrow();
  });

  it("refuses bare Job Objects and external Hyper-V switches", async () => {
    const { provider, claim, fixtures } = fakeHost("hyperv");
    await expect(
      provider.reserve({ ...claim, isolation: "job_object" as NativeBackend }),
    ).rejects.toThrow();
    fixtures.inspect = (inspection) =>
      ({
        ...inspection,
        policy: { ...inspection.policy, connection: "external" },
      }) as unknown as NativeInspection;
    await expect(provider.reserve(claim)).rejects.toThrow();
  });

  it("locks the WSL2 account across providers and verifies shutdown before reuse", async () => {
    const { provider, options, claim, events, launches, fixtures } = fakeHost("wsl2");
    const other = createWindowsProvider({ ...options, backend: "wsl2" });
    const permit = await provider.reserve(claim);
    await expect(other.reserve({ ...claim, tenantId: "tenant-2" })).rejects.toThrow();
    const box = await permit.create({ ttlMs: 5_000 });
    expect(launches[0]?.policy).toMatchObject({
      mirroredNetworking: false,
      localhostForwarding: false,
      interop: { enabled: false },
      automount: { enabled: false },
      inheritHostEnv: false,
      jobObject: { killOnClose: true, allowBreakaway: false },
    });
    expect(events).toEqual(["lock", "wsl.exe --shutdown", "start"]);
    fixtures.failShutdown = true;
    await expect(box.destroy()).rejects.toThrow();
    await expect(other.reserve(claim)).rejects.toThrow();
    fixtures.failShutdown = false;
    await box.destroy();
    expect(events.slice(-2)).toEqual(["wsl.exe --shutdown", "unlock"]);
    await (await other.reserve(claim)).release();
  });
});

it("checks WSL2 shutdown before work can be claimed and resets after a failed start", async () => {
  const { provider, claim, fixtures, launches, events } = fakeHost("wsl2");
  fixtures.failShutdown = true;
  await expect(provider.reserve(claim)).rejects.toThrow();
  expect(launches).toHaveLength(0);

  fixtures.failShutdown = false;
  fixtures.failStart = true;
  const permit = await provider.reserve(claim);
  await expect(permit.create({ ttlMs: 500 })).rejects.toThrow("start failed");
  expect(events.slice(-5)).toEqual([
    "lock",
    "wsl.exe --shutdown",
    "start",
    "wsl.exe --shutdown",
    "unlock",
  ]);
  await (await provider.reserve(claim)).release();
});

it("rechecks launched isolation and cleans up a guest with unsafe configuration", async () => {
  const { provider, claim, fixtures, events } = fakeHost("hyperv");
  const reservation = await provider.reserve(claim);
  fixtures.inspect = (inspection) => ({ ...inspection, gatewayOnlyEgress: false });
  await expect(reservation.create({ ttlMs: 500 })).rejects.toThrow();
  expect(events).toEqual(["start", "destroy"]);
  expect(await provider.list()).toEqual([]);
});

it("expires a sandbox and frees reserved capacity", async () => {
  const { provider, claim, events } = fakeHost("vm");
  const abandoned = await provider.reserve(claim);
  const reservation = await provider.reserve(claim);
  await expect(provider.reserve(claim)).rejects.toThrow();
  await abandoned.release();
  await (await provider.reserve(claim)).release();

  const sandbox = await reservation.create({ ttlMs: 10 });
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  expect(await provider.list()).toEqual([]);
  expect(events).toEqual(["start", "stop", "destroy"]);
  await expect(sandbox.exec(["echo"])).rejects.toThrow();
});
