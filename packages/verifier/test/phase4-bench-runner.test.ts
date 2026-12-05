import { generateKeyPairSync, verify } from "node:crypto";
import type { BenchEnvironment, SignedBenchProof } from "@agentrail/contracts";
import {
  type BenchLease,
  type BenchPlacement,
  canonicalJson,
  digestOfSync,
  type VerifierWorkspace,
} from "@agentrail/gates";
import { describe, expect, it, vi } from "vitest";
import { type BenchInputs, createBenchRunner } from "../src/bench/index.ts";
import { fakeChange } from "./harness.ts";

const request: Parameters<BenchPlacement["acquire"]>[0] = {
  runner: "bench",
  cpuPinning: true,
  cpuGovernor: "performance",
  idleTimeout: "5s",
  pool: "lab",
  passId: "p1",
  runId: "r1",
};
const signal = new AbortController().signal;
const command = { argv: ["bench"] };
const keys = generateKeyPairSync("ed25519");
const inputs: BenchInputs = {
  harnessHash: digestOfSync("h"),
  oracleHash: digestOfSync("o"),
  inputHash: digestOfSync("i"),
  baselineHash: digestOfSync("b"),
  candidateHash: digestOfSync("c"),
  seed: 13,
  measurementOrder: ["head", "base"],
};

function fixture() {
  const environment: BenchEnvironment = {
    hardware: "test-host",
    cpu: "test-cpu fixed",
    cores: [2, 3],
    governor: "performance",
    os: "Linux",
    kernel: "test-kernel",
    imageDigest: digestOfSync("image"),
    toolchainDigest: digestOfSync("tools"),
  };
  const state = { now: Date.now(), busy: false, measured: structuredClone(inputs) };
  const released = Promise.withResolvers<void>();
  const workspace: VerifierWorkspace = {
    exec: async () => ({ code: 0, reason: "exit", stdout: "", stderr: "", durationMs: 1 }),
    readFile: async () => null,
    dispose: vi.fn(async () => {}),
  };
  const host = {
    pool: "lab",
    hostId: "bench-1",
    cores: [2, 3],
    observe: async () => environment,
    async claim() {
      if (state.busy) return undefined;
      state.busy = true;
      return {
        async release() {
          state.busy = false;
          released.resolve();
        },
      };
    },
  };
  const worker = () =>
    createBenchRunner({
      host,
      now: () => state.now,
      ttlMs: 60_000,
      pollMs: 5,
      keyId: "lab-key",
      signingKey: keys.privateKey,
      open: async () => ({ workspace, inputs, measurement: async () => state.measured }),
    });
  const runner = worker();
  async function acquire(overrides: Partial<typeof request> = {}) {
    const answer = await runner.placement.acquire({ ...request, ...overrides }, signal);
    if (!answer.ok) throw new Error(answer.reason);
    return answer.lease;
  }
  const open = (lease: BenchLease) =>
    runner.provider(fakeChange, { runner: "bench", benchLease: lease, signal });
  return {
    worker,
    runner,
    host,
    environment,
    released: released.promise,
    workspace,
    state,
    acquire,
    open,
  };
}

describe("exclusive bench runner", () => {
  it("refuses competing workers until the workspace and host have been cleaned", async () => {
    const f = fixture();
    const other = f.worker();
    const [first, second] = await Promise.all(
      [f.runner, other].map((r) => r.placement.acquire(request, signal)),
    );
    if (!first?.ok) throw new Error("first acquisition failed");
    expect(second).toEqual({ ok: false, reason: "unavailable" });
    await expect(f.open({ ...first.lease, hostId: "wrong" })).rejects.toThrow("exclusive");
    const pass = await f.open({ ...first.lease });
    const cleanup = Promise.withResolvers<void>();
    f.workspace.dispose = () => cleanup.promise;
    const closing = pass.dispose();
    expect((await other.placement.acquire(request, signal)).ok).toBe(false);
    cleanup.resolve();
    await closing;
    const next = await other.placement.acquire(request, signal);
    if (!next.ok) throw new Error("host was not released");
    await first.lease.release();
    expect(f.state.busy).toBe(true);
    await next.lease.release();
  });
  for (const field of ["affinity", "governor", "cpu"] as const) {
    it(`rejects observed ${field} drift while the measurement is still running`, async () => {
      const f = fixture();
      const pass = await f.open(await f.acquire());
      f.workspace.exec = async (_rev, _command, active) => {
        if (field === "affinity") f.environment.cores = [2];
        else if (field === "governor") f.environment.governor = "powersave";
        else f.environment.cpu = "test-cpu dynamic";
        await new Promise<void>((resolve) =>
          active?.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("measurement stopped");
      };
      await expect(pass.exec("head", command)).rejects.toThrow("drift");
      expect(pass.benchProof).toBeUndefined();
      expect(f.state.busy).toBe(false);
      expect(f.workspace.dispose).toHaveBeenCalledTimes(1);
    });
  }
  it("verifies canonical Ed25519 bytes and rejects tampering, stale bindings, old leases and expiration", async () => {
    const f = fixture();
    const lease = await f.acquire();
    const pass = await f.open(lease);
    await pass.exec("head", command);
    const proof = pass.benchProof;
    if (!proof) throw new Error("missing proof");
    expect(
      verify(
        null,
        Buffer.from(canonicalJson(proof.manifest)),
        keys.publicKey,
        Buffer.from(proof.signature, "base64"),
      ),
    ).toBe(true);
    const reordered = {
      ...proof,
      manifest: Object.fromEntries(Object.entries(proof.manifest).reverse()),
    };
    expect(f.runner.verify(reordered, { ...lease }, inputs)).toBe(true);
    const tampered: SignedBenchProof = structuredClone(proof);
    tampered.signature = Buffer.alloc(64).toString("base64");
    expect(f.runner.verify(tampered, lease, inputs)).toBe(false);
    expect(f.runner.verify({ ...proof, keyId: "unknown" }, lease, inputs)).toBe(false);
    expect(
      f.runner.verify({ ...proof, manifest: { ...proof.manifest, seed: 33 } }, lease, {
        ...inputs,
        seed: 33,
      }),
    ).toBe(false);
    expect(f.runner.verify(proof, lease, { ...inputs, measurementOrder: ["base", "head"] })).toBe(
      false,
    );
    expect(f.runner.verify(proof, lease, { ...inputs, inputHash: digestOfSync("stale") })).toBe(
      false,
    );
    f.state.now = Date.parse(lease.expiresAt);
    expect(f.runner.verify(proof, lease, inputs)).toBe(false);
    await expect(pass.exec("head", command)).rejects.toThrow("expired");
    const next = await f.acquire({ passId: "p2" });
    expect(f.runner.verify(proof, next, inputs)).toBe(false);
    const second = await f.open(next);
    await second.exec("base", command);
    expect(second.benchProof?.manifest.environmentFingerprint).toBe(
      proof.manifest.environmentFingerprint,
    );
    await second.dispose();
  });
  it("rejects unapproved measured inputs and releases on error", async () => {
    const f = fixture();
    const pass = await f.open(await f.acquire());
    f.state.measured.seed++;
    await expect(pass.exec("head", command)).rejects.toThrow("bindings");
    expect(pass.benchProof).toBeUndefined();
    expect(f.state.busy).toBe(false);
  });
  it("allows an active measurement to outlast the idle timeout", async () => {
    const f = fixture();
    const lease = await f.acquire({ idleTimeout: "1s" });
    const pass = await f.open({ ...lease });
    const exec = f.workspace.exec.bind(f.workspace);
    f.workspace.exec = async (...args) => {
      f.state.now += 5_000;
      return exec(...args);
    };
    await pass.exec("head", command);
    expect(f.runner.verify(pass.benchProof, lease, inputs)).toBe(true);
    await pass.dispose();
  });
  it("reaps an abandoned idle workspace and admits a subsequent pass", async () => {
    const f = fixture();
    const first = await f.acquire({ idleTimeout: "1s" });
    const pass = await f.open(first);
    await f.released;
    await first.release(); // Join the reaper after it has initiated physical release.
    expect(f.workspace.dispose).toHaveBeenCalledTimes(1);
    const next = await f.acquire();
    await expect(pass.exec("head", command)).rejects.toThrow();
    expect(next.leaseId).not.toBe(first.leaseId);
    await next.release();
  });
  it("releases a failed command without issuing a proof", async () => {
    const f = fixture();
    const lease = await f.acquire();
    const pass = await f.open(lease);
    f.workspace.exec = async () => ({
      code: 1,
      reason: "exit",
      stdout: "",
      stderr: "failure",
      durationMs: 1,
    });
    expect((await pass.exec("head", command)).code).toBe(1);
    expect(pass.benchProof).toBeUndefined();
    expect(f.workspace.dispose).toHaveBeenCalledTimes(1);
    expect(f.state.busy).toBe(false);
  });
  it("rejects missing controls before handing out a lease", async () => {
    const f = fixture();
    f.environment.imageDigest = "";
    expect(await f.runner.placement.acquire(request, signal)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(f.state.busy).toBe(false);
  });
});
