import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimBenchHost, createLinuxBenchHost } from "../src/bench/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p4-03-bench-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("atomically locks a physical host across independent claimants until cleanup settles", async () => {
  const path = join(dir, "active");
  const done = Promise.withResolvers<void>();
  const clean = vi.fn(() => done.promise);
  const locks = await Promise.all(Array.from({ length: 8 }, () => claimBenchHost(path, clean)));
  expect(locks.filter(Boolean)).toHaveLength(1);
  const lock = locks.find(Boolean);
  if (!lock) throw new Error("missing lock");
  const releases = [lock.release(), lock.release()];
  expect(await claimBenchHost(path, clean)).toBeUndefined();
  done.resolve();
  await Promise.all(releases);
  expect(clean).toHaveBeenCalledTimes(1);
  const next = await claimBenchHost(path, clean);
  expect(next).toBeDefined();
  await next?.release();
});

it("quarantines the host when cleanup fails", async () => {
  const path = join(dir, "active");
  const lock = await claimBenchHost(path, async () => {
    throw new Error("cleanup failed");
  });
  await expect(lock?.release()).rejects.toThrow("cleanup failed");
  expect(await claimBenchHost(path, async () => {})).toBeUndefined();
});

it("pins the effective cpuset and captures governor, thread affinity, SMT and frequency limits", async () => {
  const cgroup = join(dir, "cgroup");
  const put = async (path: string, value: string) => {
    const dest = join(dir, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, value);
  };
  await Promise.all(
    Object.entries({
      "cgroup/cgroup.events": "populated 0\n",
      "cgroup/cpuset.cpus.effective": "0",
      "cgroup/cgroup.threads": "100",
      "proc/100/status": "Name: bench\nCpus_allowed_list:\t0\n",
      "sys/class/dmi/id/product_name": "Test machine",
      "sys/devices/system/cpu/smt/active": "0",
      "sys/devices/system/cpu/cpu0/cpufreq/scaling_governor": "performance",
      "sys/devices/system/cpu/cpu0/cpufreq/scaling_min_freq": "2000000",
      "sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq": "2000000",
    }).map(([name, value]) => put(name, value)),
  );
  const host = createLinuxBenchHost({
    pool: "test",
    hostId: "test-1",
    cores: [0],
    cgroup,
    lockPath: join(dir, "lock"),
    sysRoot: join(dir, "sys"),
    procRoot: join(dir, "proc"),
    clean: async () => {},
    inspectRuntime: async () => ({ imageDigest: "image", toolchainDigest: "tools" }),
  });
  const lock = await host.claim();
  expect(lock).toBeDefined();
  expect(await readFile(join(cgroup, "cpuset.cpus"), "utf8")).toBe("0");
  const snapshot = await host.observe();
  expect(snapshot.cores).toEqual([0]);
  expect(snapshot.governor).toBe("performance");
  expect(snapshot.hardware).toBe("Test machine");
  expect(JSON.parse(snapshot.cpu)).toMatchObject({
    smt: false,
    settings: [{ minKHz: "2000000", maxKHz: "2000000" }],
  });
  await put("proc/100/status", "Cpus_allowed_list:\t1\n");
  await expect(host.observe()).rejects.toThrow("affinity");
  await lock?.release();
});
