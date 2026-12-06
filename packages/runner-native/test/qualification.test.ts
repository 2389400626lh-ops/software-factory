import { describe, expect, it } from "vitest";
import { type QualificationFixture, qualify } from "../src/qualification.ts";
import { fakeHost } from "./driver-fixture.ts";

const host = { os: "darwin", arch: "arm64", version: "fixture-os" };

function setup(overrides: Partial<QualificationFixture> = {}) {
  const { driver, events } = fakeHost("vm");
  const fixture: QualificationFixture = {
    async canary(_sandbox, _channel) {
      return "denied";
    },
    async egress(_sandbox, probe) {
      return probe === "gateway" ? "reachable" : "denied";
    },
    async cleanup(id) {
      return id && events.includes("destroy")
        ? {
            guest: true,
            processes: true,
            storage: true,
            gateway: true,
            utilityVm: null,
            fixtures: true,
          }
        : undefined;
    },
    ...overrides,
  };
  const load = async () => ({
    driver,
    async seedCanary(marker: string) {
      expect(marker.startsWith("test-token-native-")).toBe(true);
      return fixture;
    },
  });
  return { load, events };
}

describe("native host qualification", () => {
  it("requires a real backend, correct host, and active checks", async () => {
    const { load, events } = setup();
    const report = await qualify({
      args: ["--backend=vm", "--driver=/test-driver.ts"],
      host,
      load,
    });
    expect(report).toMatchObject({
      ok: true,
      host,
      backend: "vm",
      backendVersions: { backend: "fixture-v1" },
      canary: { env: true, files: true, credentialHelpers: true, agentSockets: true },
      egress: { gateway: true, directTcp: true, directUdp: true, hostLoopback: true },
      cleanup: {
        guest: true,
        processes: true,
        storage: true,
        gateway: true,
        utilityVm: null,
        fixtures: true,
      },
    });
    expect(events).toEqual(["start", "stop", "destroy"]);
  });

  it("fails closed on canary visibility, inconclusive egress or unverified cleanup", async () => {
    const variants: Partial<QualificationFixture>[] = [
      {
        async canary(_box, channel) {
          return channel === "agentSockets" ? "visible" : "denied";
        },
      },
      {
        async egress(_box, probe) {
          return probe === "gateway" ? "reachable" : "inconclusive";
        },
      },
      {
        async cleanup() {
          return undefined;
        },
      },
    ];
    for (const variant of variants) {
      const { load, events } = setup(variant);
      const report = await qualify({ args: ["--driver=/test-driver.ts"], host, load });
      expect(report.ok).toBe(false);
      expect(events).toContain("destroy");
    }
  });

  it("fails without a driver, with mismatched OS or arch, or in dry-run mode", async () => {
    const load = async () => {
      throw new Error("must never load a driver");
    };
    for (const args of [
      [],
      ["--backend=junk"],
      ["--backend=wsl2"],
      ["--dry-run", "--driver=/test-driver.ts"],
    ]) {
      const report = await qualify({ args, host, load });
      expect(report.ok).toBe(false);
      expect(report.errors).not.toContain("driver-load");
    }
    const report = await qualify({
      args: ["--driver=/test-driver.ts"],
      host: { ...host, arch: "ia32" },
      load,
    });
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("unsupported-host");
  });
});
