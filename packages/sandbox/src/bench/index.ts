// Host-side controls. All workers on a physical host share the same trusted lock path.
// The runner launches its workspace in the configured, non-delegated cgroup v2 leaf.
import { mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { cpus, release, type } from "node:os";
import { join } from "node:path";

/** Atomic across worker processes. Retain the lock after a crash or failed cleanup. */
export async function claimBenchHost(path: string, clean: () => Promise<void>) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
  let releasing: Promise<void> | undefined;
  return {
    release() {
      releasing ??= clean().then(() => rmdir(path));
      return releasing;
    },
  };
}

function coresFromList(list: string): number[] {
  const cores: number[] = [];
  for (const part of list.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw new Error("Missing effective CPU affinity");
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (last < first || last > 65535) throw new Error("Invalid effective CPU affinity");
    for (let core = first; core <= last; core++) cores.push(core);
  }
  return cores;
}

async function observed(path: string) {
  const value = (await readFile(path, "utf8")).trim();
  if (!value) throw new Error("Missing bench host control");
  return value;
}

export function createLinuxBenchHost(options: {
  hostId: string;
  pool: string;
  cores: number[];
  lockPath: string;
  cgroup: string;
  /** Host procfs and sysfs mount points (can be mounted outside a supervisor container). */
  procRoot?: string;
  sysRoot?: string;
  /** Inspect the mounted workspace image and toolchain through the trusted host. */
  inspectRuntime(): Promise<{ imageDigest: string; toolchainDigest: string }>;
  /** Stop and remove all lease workspaces before the next acquisition. */
  clean(): Promise<void>;
}) {
  const effective = join(options.cgroup, "cpuset.cpus.effective");
  const cores = [...options.cores].sort((a, b) => a - b);
  if (
    !cores.length ||
    new Set(cores).size !== cores.length ||
    cores.some((core) => !Number.isSafeInteger(core) || core < 0 || core > 65535)
  )
    throw new Error("Invalid pinned CPU set");
  const sys = options.sysRoot ?? "/sys";
  const proc = options.procRoot ?? "/proc";
  async function requireEmpty() {
    if (!/^populated 0$/m.test(await observed(join(options.cgroup, "cgroup.events"))))
      throw new Error("Bench cgroup is populated");
  }
  return {
    hostId: options.hostId,
    pool: options.pool,
    cores: [...cores],
    async claim() {
      const lock = await claimBenchHost(options.lockPath, async () => {
        await options.clean();
        await requireEmpty();
      });
      if (!lock) return undefined;
      // A dirty cgroup on entry is quarantined for operator recovery.
      await requireEmpty();
      try {
        await writeFile(join(options.cgroup, "cpuset.cpus"), cores.join(","));
        if (coresFromList(await observed(effective)).join() !== cores.join())
          throw new Error("Kernel did not apply bench CPU pinning");
        return lock;
      } catch (error) {
        await lock.release();
        throw error;
      }
    },
    async observe() {
      const cores = coresFromList(await observed(effective));
      const processors = cpus();
      const settings = await Promise.all(
        cores.map(async (id) => {
          const base = join(sys, `devices/system/cpu/cpu${id}/cpufreq`);
          const model = processors[id]?.model;
          if (!model) throw new Error("Missing CPU identity");
          const [governor, min, max] = await Promise.all(
            ["scaling_governor", "scaling_min_freq", "scaling_max_freq"].map((name) =>
              observed(join(base, name)),
            ),
          );
          if (
            !min ||
            !max ||
            !/^[1-9]\d*$/.test(min) ||
            !/^[1-9]\d*$/.test(max) ||
            BigInt(min) > BigInt(max)
          )
            throw new Error("Missing CPU frequency limits");
          return { model, governor, minKHz: min, maxKHz: max };
        }),
      );
      const governor = settings[0]?.governor;
      if (!governor || settings.some((setting) => setting.governor !== governor))
        throw new Error("Inconsistent CPU governors");
      // A workload can narrow its own affinity below the cgroup's effective cpuset.
      const tids = (await readFile(join(options.cgroup, "cgroup.threads"), "utf8")).trim();
      for (const tid of tids ? tids.split(/\s+/) : []) {
        if (!/^\d+$/.test(tid)) throw new Error("Invalid bench thread");
        const status = await observed(join(proc, tid, "status"));
        const affinity = /^Cpus_allowed_list:\s*(\S+)$/m.exec(status)?.[1] ?? "";
        if (coresFromList(affinity).join() !== cores.join())
          throw new Error("Bench thread affinity drift");
      }
      const smt = await observed(join(sys, "devices/system/cpu/smt/active"));
      if (smt !== "0" && smt !== "1") throw new Error("Unknown SMT setting");
      return {
        ...(await options.inspectRuntime()),
        hardware: await observed(join(sys, "class/dmi/id/product_name")),
        // The v1 manifest has a string for CPU identity. Include observed per-core controls.
        cpu: JSON.stringify({ smt: smt === "1", settings }),
        governor,
        cores,
        os: type(),
        kernel: release(),
      };
    },
  };
}
